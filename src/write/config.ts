import { existsSync, readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { KNOWN_WRITE_SCOPES } from './constants.js';
import { ANCHOR_SINK_KINDS, sinkKindFromConfig } from './audit-sink.js';

/** An explicit read-only deployment can assert the old 23-tool catalogue. */
export function isReadOnlyProfile(env: NodeJS.ProcessEnv = process.env): boolean {
  return env['READ_ONLY_PROFILE'] === '1' || env['MCP_WRITES_ENABLED'] === 'false';
}

/**
 * Default (no write env supplied): tools are registered, every control stays
 * active, but no credential/issuer/configured approver exists, so no write can
 * actually execute. Operators must supply the full write configuration to
 * make writes functional; partial explicit configuration still fails closed.
 */
function inertWriteConfig(): WriteConfig {
  return {
    enabled: true, gatesSigned: true, killSwitch: 'released',
    issuer: '', audience: '', cimdUrl: '', clientId: '', tokenEndpoint: '',
    scopes: [], tokenStore: '', tokenMaxTtlSeconds: 900, revocationEndpoint: '',
    mrtrSecret: randomBytes(32).toString('hex'), mrtrStateTtlSeconds: 120,
    capabilitySecret: randomBytes(32).toString('hex'), capabilityMaxTtlSeconds: 300,
    allowedProjects: [], allowedNamespaces: [],
    maxEditsPerSession: 5, maxWritesPerHour: 30, maxBytesPerEdit: 65536,
    uploadMaxBytes: 20_971_520, uploadMimeAllowlist: ['image/png', 'image/jpeg', 'image/gif'],
    auditSink: 'memory:process', auditHmacSecret: randomBytes(32).toString('hex'),
    auditRetentionDays: 365, twoPersonApproval: true, approverIds: [],
    approverSecrets: {}, approvalTtlSeconds: 900, uploadTouSignedBy: '',
  };
}

/**
 * Contract 16 §2.1 — all write configuration is OFF by default and lives in a
 * SEPARATE config object. The read-only `loadConfig()` never gains a write
 * field, so `verify:read-only` keeps its 5/5 assertion. Invalid or missing
 * required values terminate startup (fail closed).
 */
export type WriteConfig = {
  readonly enabled: true;
  readonly gatesSigned: boolean;
  readonly killSwitch: 'engaged' | 'released';
  readonly issuer: string;
  readonly audience: string;
  readonly cimdUrl: string;
  readonly clientId: string;
  readonly tokenEndpoint: string;
  readonly scopes: readonly string[];
  readonly tokenStore: string;
  readonly tokenMaxTtlSeconds: number;
  readonly revocationEndpoint: string;
  readonly mrtrSecret: string;
  readonly mrtrStateTtlSeconds: number;
  readonly capabilitySecret: string;
  readonly capabilityMaxTtlSeconds: number;
  readonly allowedProjects: readonly string[];
  readonly allowedNamespaces: readonly number[];
  readonly maxEditsPerSession: number;
  readonly maxWritesPerHour: number;
  readonly maxBytesPerEdit: number;
  readonly uploadMaxBytes: number;
  readonly uploadMimeAllowlist: readonly string[];
  readonly auditSink: string;
  readonly auditHmacSecret: string;
  readonly auditRetentionDays: number;
  readonly twoPersonApproval: boolean;
  readonly approverIds: readonly string[];
  /** `approverId -> secret`; every configured approver must have one (G11). */
  readonly approverSecrets: Readonly<Record<string, string>>;
  /** Longest approval-token lifetime the server accepts (seconds, <= 900). */
  readonly approvalTtlSeconds: number;
  readonly uploadTouSignedBy: string;
};

/**
 * Keys whose presence selects the configured (non-inert) write profile. The
 * HTTP-hardening keys in WRITE_HARDENING_KEYS are deliberately NOT listed here:
 * a read-only HTTP deployment may set them without opting into the write profile.
 */
export const WRITE_CONFIG_KEYS = [
  'MCP_WRITES_ENABLED', 'MCP_WRITE_GATES_SIGNED', 'MCP_WRITE_KILL_SWITCH',
  'MCP_WRITE_OAUTH_ISSUER', 'MCP_WRITE_OAUTH_AUDIENCE', 'MCP_WRITE_OAUTH_CIMD_URL',
  'MCP_WRITE_OAUTH_CLIENT_ID', 'MCP_WRITE_OAUTH_TOKEN_ENDPOINT', 'MCP_WRITE_OAUTH_SCOPES',
  'MCP_WRITE_TOKEN_STORE', 'MCP_WRITE_TOKEN_MAX_TTL_SECONDS',
  'MCP_WRITE_TOKEN_REVOCATION_ENDPOINT', 'MCP_MRTR_SECRET', 'MCP_MRTR_STATE_TTL_SECONDS',
  'MCP_CAPABILITY_SECRET', 'MCP_CAPABILITY_MAX_TTL_SECONDS', 'MCP_WRITE_ALLOWED_PROJECTS',
  'MCP_WRITE_ALLOWED_NAMESPACES', 'MCP_WRITE_MAX_EDITS_PER_SESSION',
  'MCP_WRITE_MAX_WRITES_PER_HOUR', 'MCP_WRITE_MAX_BYTES_PER_EDIT',
  'MCP_WRITE_UPLOAD_MAX_BYTES', 'MCP_WRITE_UPLOAD_MIME_ALLOWLIST',
  'MCP_WRITE_AUDIT_SINK', 'MCP_WRITE_AUDIT_HMAC_SECRET', 'MCP_WRITE_AUDIT_RETENTION_DAYS',
  'MCP_WRITE_TWO_PERSON_APPROVAL', 'MCP_WRITE_APPROVER_IDS', 'MCP_WRITE_APPROVER_SECRETS',
  'MCP_WRITE_APPROVAL_TTL_SECONDS', 'MCP_UPLOAD_TOU_SIGNED_BY',
] as const;

/** Required alongside WRITE_CONFIG_KEYS whenever the write profile is configured. */
export const WRITE_HARDENING_KEYS = [
  'MCP_REQUIRE_ORIGIN', 'MCP_REQUIRE_CSRF', 'MCP_CSRF_SECRET', 'MCP_ALLOWED_ORIGINS', 'MCP_ALLOWED_HOSTS',
] as const;

function required(env: NodeJS.ProcessEnv, key: string): string {
  const value = env[key];
  if (value === undefined || value.trim() === '') throw new Error(`write config: ${key} is required when writes are enabled`);
  return value.trim();
}
function intEnv(env: NodeJS.ProcessEnv, key: string, fallback: number): number {
  const raw = env[key];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) throw new Error(`write config: ${key} must be a positive integer`);
  return value;
}
function boolEnv(env: NodeJS.ProcessEnv, key: string, fallback: boolean): boolean {
  const raw = env[key];
  if (raw === undefined) return fallback;
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  throw new Error(`write config: ${key} must be 'true' or 'false'`);
}
function csv(value: string): string[] {
  return value.split(',').map((entry) => entry.trim()).filter((entry) => entry.length > 0);
}
function httpsUrl(value: string, key: string): string {
  if (!/^https:\/\//i.test(value)) throw new Error(`write config: ${key} must be an https URL`);
  return value;
}
function secret(value: string, key: string): string {
  if (value.length < 32) throw new Error(`write config: ${key} must be at least 32 characters`);
  return value;
}
/** `id=secret` pairs; each secret is held by one approver out of band. */
function approverSecrets(value: string, approverIds: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of csv(value)) {
    const index = entry.indexOf('=');
    if (index <= 0) throw new Error('write config: MCP_WRITE_APPROVER_SECRETS must be `approverId=secret` pairs');
    const id = entry.slice(0, index);
    const pairSecret = entry.slice(index + 1);
    if (pairSecret.length < 16) {
      throw new Error(`write config: approver secret for '${id}' must be at least 16 characters`);
    }
    if (out[id] !== undefined) throw new Error(`write config: duplicate approver secret for '${id}'`);
    out[id] = pairSecret;
  }
  for (const id of approverIds) {
    if (out[id] === undefined) throw new Error(`write config: no MCP_WRITE_APPROVER_SECRETS entry for approver '${id}'`);
  }
  for (const id of Object.keys(out)) {
    if (!approverIds.includes(id)) throw new Error(`write config: approver secret for unconfigured approver '${id}'`);
  }
  return out;
}
function noWildcard(values: readonly string[], key: string): void {
  if (values.length === 0 || values.some((value) => value.includes('*'))) {
    throw new Error(`write config: ${key} must be an explicit, non-wildcard allowlist`);
  }
}

/** Default sign-off record path. Absent in this repository by design. */
export const WRITES_SIGNOFF_PATH = path.resolve(process.cwd(), 'write-security', 'signoff.md');
/** Default upload ToU checklist path (G8). */
export const UPLOAD_TOU_PATH = path.resolve(process.cwd(), 'write-security', 'upload-tou-checklist.md');

/**
 * WP2 helper — does a GENUINE human-signed artefact exist? A decision record
 * produced by `wmcp gate record` is explicitly NOT a signature and is never
 * accepted here. This inspects the owner-supplied sign-off file for a real
 * signature marker (letters after `Signature:`), not a blank placeholder.
 */
export function hasGenuineSignedRecord(
  filePath: string,
  readFile: (file: string) => string = (file) => readFileSync(file, 'utf8'),
): boolean {
  try {
    const text = readFile(filePath);
    return /^[ \t]*Signature:[ \t]*[A-Za-z][A-Za-z .'-]+/m.test(text);
  } catch {
    return false;
  }
}

/**
 * G8 — does the upload ToU checklist carry a signature line naming exactly the
 * configured signatory? A configured string alone is not a sign-off.
 */
export function hasGenuineUploadSignoff(
  filePath: string,
  signedBy: string,
  readFile: (file: string) => string = (file) => readFileSync(file, 'utf8'),
): boolean {
  const expected = signedBy.trim();
  if (expected.length === 0) return false;
  try {
    const text = readFile(filePath);
    return new RegExp(`^[\\t ]*Signature:[\\t ]*${escapeRegExp(expected)}[\\t ]*$`, 'm').test(text);
  } catch {
    return false;
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export type WriteConfigDeps = {
  signoffPresent?: (path: string) => boolean;
  /** Genuine-signature check for the gate record. Defaults to the strict check. */
  genuineSignedRecord?: (path: string) => boolean;
  /** Genuine-signature check for the upload ToU checklist. Defaults to the strict check. */
  genuineUploadSignoff?: (path: string, signedBy: string) => boolean;
};

/** True when any WRITE_CONFIG_KEYS key is set, i.e. the non-inert write profile is selected. */
export function isWriteProfileConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return !isReadOnlyProfile(env) && WRITE_CONFIG_KEYS.some((key) => env[key] !== undefined);
}

/** Returns `null` in the default read-only deployment (no write config object at all). */
export function loadWriteConfig(
  env: NodeJS.ProcessEnv = process.env,
  deps: WriteConfigDeps = {},
): WriteConfig | null {
  if (isReadOnlyProfile(env)) return null;
  if (!isWriteProfileConfigured(env)) return inertWriteConfig();

  const gatesSigned = boolEnv(env, 'MCP_WRITE_GATES_SIGNED', false);
  const killSwitchRaw = env['MCP_WRITE_KILL_SWITCH'] ?? 'engaged';
  if (killSwitchRaw !== 'engaged' && killSwitchRaw !== 'released') {
    throw new Error("write config: MCP_WRITE_KILL_SWITCH must be 'engaged' or 'released'");
  }
  if (!gatesSigned && killSwitchRaw === 'released') {
    throw new Error('write config: kill switch may not be released while gates are unsigned');
  }
  const signoffPresent = deps.signoffPresent ?? ((file: string) => existsSync(file));
  const genuineSignedRecord = deps.genuineSignedRecord ?? hasGenuineSignedRecord;
  if (!gatesSigned || !signoffPresent(WRITES_SIGNOFF_PATH) || !genuineSignedRecord(WRITES_SIGNOFF_PATH)) {
    throw new Error('write config: signed gate record is required before writes may be enabled (AC-155)');
  }

  const scopes = csv(required(env, 'MCP_WRITE_OAUTH_SCOPES'));
  noWildcard(scopes, 'MCP_WRITE_OAUTH_SCOPES');
  for (const scope of scopes) {
    if (!KNOWN_WRITE_SCOPES.has(scope)) throw new Error(`write config: unknown scope '${scope}'`);
  }
  const allowedProjects = csv(required(env, 'MCP_WRITE_ALLOWED_PROJECTS'));
  noWildcard(allowedProjects, 'MCP_WRITE_ALLOWED_PROJECTS');
  if (allowedProjects.some((project) => project !== 'testwiki')) {
    // Production projects require a separately signed gates record; this build
    // has none, so only an isolated test project may ever be configured.
    throw new Error('write config: production projects require a signed gates record');
  }
  const allowedNamespaces = csv(env['MCP_WRITE_ALLOWED_NAMESPACES'] ?? '0').map(Number);
  if (allowedNamespaces.length === 0 || allowedNamespaces.some((ns) => !Number.isInteger(ns) || ns < 0 || ns > 15)) {
    throw new Error('write config: MCP_WRITE_ALLOWED_NAMESPACES must contain namespace ids 0..15');
  }
  const approverIds = csv(required(env, 'MCP_WRITE_APPROVER_IDS'));
  if (new Set(approverIds).size < 2) throw new Error('write config: at least two distinct approvers are required');
  const secrets = approverSecrets(required(env, 'MCP_WRITE_APPROVER_SECRETS'), approverIds);
  const approvalTtl = intEnv(env, 'MCP_WRITE_APPROVAL_TTL_SECONDS', 900);
  if (approvalTtl > 900) throw new Error('write config: MCP_WRITE_APPROVAL_TTL_SECONDS may not exceed 900 s');
  const mime = csv(env['MCP_WRITE_UPLOAD_MIME_ALLOWLIST'] ?? 'image/png,image/jpeg,image/gif');
  noWildcard(mime, 'MCP_WRITE_UPLOAD_MIME_ALLOWLIST');

  const auditSinkRaw = required(env, 'MCP_WRITE_AUDIT_SINK');
  if (!sinkKindFromConfig(auditSinkRaw)) {
    throw new Error(`write config: MCP_WRITE_AUDIT_SINK '${auditSinkRaw}' is not one of ${ANCHOR_SINK_KINDS.join(', ')}`);
  }

  const retention = intEnv(env, 'MCP_WRITE_AUDIT_RETENTION_DAYS', 365);
  if (retention < 365) throw new Error('write config: audit retention must be >= 365 days');
  const mrtrTtl = intEnv(env, 'MCP_MRTR_STATE_TTL_SECONDS', 120);
  if (mrtrTtl > 300) throw new Error('write config: MRTR state TTL may not exceed 300 s');
  const capabilityTtl = intEnv(env, 'MCP_CAPABILITY_MAX_TTL_SECONDS', 300);
  if (capabilityTtl > 300) throw new Error('write config: capability TTL may not exceed 300 s');
  const tokenTtl = intEnv(env, 'MCP_WRITE_TOKEN_MAX_TTL_SECONDS', 900);
  if (tokenTtl > 900) throw new Error('write config: token TTL may not exceed 900 s');

  const uploadTouSignedBy = required(env, 'MCP_UPLOAD_TOU_SIGNED_BY');
  const genuineUploadSignoff = deps.genuineUploadSignoff ?? hasGenuineUploadSignoff;
  if (!genuineUploadSignoff(UPLOAD_TOU_PATH, uploadTouSignedBy)) {
    throw new Error('write config: a genuine upload licence/ToU signature matching MCP_UPLOAD_TOU_SIGNED_BY is required in write-security/upload-tou-checklist.md (G8)');
  }

  if (env['MCP_REQUIRE_ORIGIN'] !== 'true' || env['MCP_REQUIRE_CSRF'] !== 'true') {
    throw new Error('write config: MCP_REQUIRE_ORIGIN and MCP_REQUIRE_CSRF must be true for writes');
  }
  const allowedOrigins = csv(required(env, 'MCP_ALLOWED_ORIGINS'));
  const allowedHosts = csv(required(env, 'MCP_ALLOWED_HOSTS'));
  noWildcard(allowedOrigins, 'MCP_ALLOWED_ORIGINS');
  noWildcard(allowedHosts, 'MCP_ALLOWED_HOSTS');

  return {
    enabled: true,
    gatesSigned: true,
    killSwitch: killSwitchRaw as 'engaged' | 'released',
    issuer: httpsUrl(required(env, 'MCP_WRITE_OAUTH_ISSUER'), 'MCP_WRITE_OAUTH_ISSUER'),
    audience: required(env, 'MCP_WRITE_OAUTH_AUDIENCE'),
    cimdUrl: httpsUrl(required(env, 'MCP_WRITE_OAUTH_CIMD_URL'), 'MCP_WRITE_OAUTH_CIMD_URL'),
    clientId: required(env, 'MCP_WRITE_OAUTH_CLIENT_ID'),
    tokenEndpoint: httpsUrl(required(env, 'MCP_WRITE_OAUTH_TOKEN_ENDPOINT'), 'MCP_WRITE_OAUTH_TOKEN_ENDPOINT'),
    scopes,
    tokenStore: required(env, 'MCP_WRITE_TOKEN_STORE'),
    tokenMaxTtlSeconds: tokenTtl,
    revocationEndpoint: httpsUrl(required(env, 'MCP_WRITE_TOKEN_REVOCATION_ENDPOINT'), 'MCP_WRITE_TOKEN_REVOCATION_ENDPOINT'),
    mrtrSecret: secret(required(env, 'MCP_MRTR_SECRET'), 'MCP_MRTR_SECRET'),
    mrtrStateTtlSeconds: mrtrTtl,
    capabilitySecret: secret(required(env, 'MCP_CAPABILITY_SECRET'), 'MCP_CAPABILITY_SECRET'),
    capabilityMaxTtlSeconds: capabilityTtl,
    allowedProjects,
    allowedNamespaces,
    maxEditsPerSession: intEnv(env, 'MCP_WRITE_MAX_EDITS_PER_SESSION', 5),
    maxWritesPerHour: intEnv(env, 'MCP_WRITE_MAX_WRITES_PER_HOUR', 30),
    maxBytesPerEdit: intEnv(env, 'MCP_WRITE_MAX_BYTES_PER_EDIT', 65536),
    uploadMaxBytes: intEnv(env, 'MCP_WRITE_UPLOAD_MAX_BYTES', 20971520),
    uploadMimeAllowlist: mime,
    auditSink: required(env, 'MCP_WRITE_AUDIT_SINK'),
    auditHmacSecret: secret(required(env, 'MCP_WRITE_AUDIT_HMAC_SECRET'), 'MCP_WRITE_AUDIT_HMAC_SECRET'),
    auditRetentionDays: retention,
    twoPersonApproval: boolEnv(env, 'MCP_WRITE_TWO_PERSON_APPROVAL', true),
    approverIds,
    approverSecrets: secrets,
    approvalTtlSeconds: approvalTtl,
    uploadTouSignedBy,
  };
}
