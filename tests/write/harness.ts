import { generateKeyPairSync, sign as signBytes, createHash } from 'node:crypto';
import type { WriteConfig } from '../../src/write/config.js';
import { AuditStore } from '../../src/write/audit.js';
import { issueApprovalToken } from '../../src/write/approvers.js';
import { JtiLedger } from '../../src/write/tokens.js';
import { WriteRuntime, type MutateResult, type PreviewResult, type WriteInvocation, type WriteTransport } from '../../src/write/handlers.js';
import { createWriteHandlers, type WriteHandler } from '../../src/write/handlers.js';
import type { WriteToolName } from '../../src/write/constants.js';
import type { ResolveResult } from '../../src/types.js';
import { resolveTarget } from '../../src/resolver.js';
import type { ToolResponse } from '../../src/types.js';
import type { UploadPayload } from '../../src/write/transport.js';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = publicKey.export({ format: 'jwk' });
export const TEST_KID = 'test-key-1';

/** Per-approver secrets; in production each is held only by its approver and the server. */
export const TEST_APPROVER_SECRETS: Readonly<Record<string, string>> = {
  'approver-a': 'approver-a-secret-0123456789',
  'approver-b': 'approver-b-secret-0123456789',
};

export function testWriteConfig(overrides: Partial<WriteConfig> = {}): WriteConfig {
  return {
    enabled: true, gatesSigned: true, killSwitch: 'released',
    issuer: 'https://issuer.example', audience: 'wikimedia-mcp-write',
    cimdUrl: 'https://issuer.example/.well-known/client.json',
    clientId: 'client-1', tokenEndpoint: 'https://issuer.example/token',
    scopes: ['edit', 'protect', 'move', 'delete', 'upload'], tokenStore: 'secret-store:write',
    tokenMaxTtlSeconds: 900, revocationEndpoint: 'https://issuer.example/revoke',
    mrtrSecret: 'mrtr-secret-that-is-at-least-32-chars-long', mrtrStateTtlSeconds: 120,
    capabilitySecret: 'capability-secret-that-is-32-chars-minimum', capabilityMaxTtlSeconds: 300,
    allowedProjects: ['testwiki'], allowedNamespaces: [0, 6],
    maxEditsPerSession: 5, maxWritesPerHour: 30, maxBytesPerEdit: 65536,
    uploadMaxBytes: 2_097_152, uploadMimeAllowlist: ['image/png', 'image/jpeg', 'image/gif'],
    auditSink: 'memory:test', auditHmacSecret: 'audit-secret-that-is-at-least-32-characters',
    auditRetentionDays: 365, twoPersonApproval: true,
    approverIds: ['approver-a', 'approver-b'], approverSecrets: TEST_APPROVER_SECRETS, approvalTtlSeconds: 900,
    uploadTouSignedBy: '',
    ...overrides,
  };
}

export function makeJwt(options: {
  iss?: string; aud?: string; scope?: string; sub?: string; exp?: number; nbf?: number; tenant?: string;
} = {}): string {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'RS256', kid: TEST_KID, typ: 'JWT' };
  const claims = {
    iss: options.iss ?? 'https://issuer.example',
    aud: options.aud ?? 'wikimedia-mcp-write',
    sub: options.sub ?? 'requester-1',
    tenant: options.tenant ?? 't-17',
    scope: options.scope ?? 'edit protect move delete upload',
    iat: now, nbf: options.nbf ?? now - 5, exp: options.exp ?? now + 600,
  };
  const input = `${Buffer.from(JSON.stringify(header)).toString('base64url')}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}`;
  const signature = signBytes('RSA-SHA256', Buffer.from(input), privateKey).toString('base64url');
  return `${input}.${signature}`;
}

export function makeFetch(config: WriteConfig, options: { tokenEndpointIss?: string; jwks?: object } = {}) {
  return async (url: string): Promise<Response> => {
    if (url === config.cimdUrl) {
      return new Response(JSON.stringify({
        client_id: config.clientId, token_endpoint: config.tokenEndpoint,
        jwks_uri: `${config.issuer}/jwks`, scopes_supported: config.scopes,
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url === `${config.issuer}/jwks`) {
      return new Response(JSON.stringify({ keys: [{ ...jwk, kid: TEST_KID, use: 'sig', alg: 'RS256' }] }), {
        status: 200, headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url === config.tokenEndpoint) {
      return new Response(JSON.stringify({ iss: options.tokenEndpointIss ?? config.issuer }), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };
}

export function stateHashOf(state: string): string {
  return createHash('sha256').update(state).digest('hex');
}

/** Two approvals bound to one preview state, as the approvers would mint them. */
export function approvalTokensFor(state: string, config = testWriteConfig(), approvers = config.approverIds): string[] {
  return approvers.map((approver) => issueApprovalToken({
    approver, secret: config.approverSecrets[approver] ?? 'missing-secret-000000', stateHash: stateHashOf(state),
  }));
}

export class FakeTransport implements WriteTransport {
  readonly mutations: Array<{ action: string; params: Record<string, string>; token: string; file?: UploadPayload }> = [];
  readonly previews: string[] = [];
  /** Bearer token supplied to every preview/CSRF fetch (L-2). */
  readonly previewTokens: string[] = [];
  revision = 100;
  newRevision = 101;
  currentText = 'prior text';
  protections: Array<{ type: string; level: string; expiry: string }> = [
    { type: 'edit', level: 'autoconfirmed', expiry: 'infinite' },
  ];
  mutateOk = true;
  mutateStatus = 200;
  apiErrorCode: string | null = null;
  /** Namespace MediaWiki reports for every previewed title (M-4). */
  namespace = 0;
  exists = true;

  async preview(_target: ResolveResult, title: string, bearerToken: string): Promise<PreviewResult> {
    this.previews.push(title);
    this.previewTokens.push(bearerToken);
    return {
      revision: this.revision, baseTimestamp: '2026-11-01T00:00:00Z', namespace: this.namespace, exists: this.exists,
      contentHash: 'sha256:prior', currentText: this.currentText,
      csrfToken: 'server-csrf-token', protections: [...this.protections], protected: this.protections.length > 0,
    };
  }
  async mutate(
    _target: ResolveResult, action: 'edit' | 'protect' | 'move' | 'delete' | 'upload',
    params: Record<string, string>, token: string, _signal?: AbortSignal, file?: UploadPayload,
  ): Promise<MutateResult> {
    this.mutations.push({ action, params, token, ...(file === undefined ? {} : { file }) });
    return {
      ok: this.mutateOk, newRevision: this.newRevision, logId: 42,
      status: this.mutateStatus, retryAfterMs: 1000, apiErrorCode: this.apiErrorCode,
    };
  }
}

export type Harness = {
  runtime: WriteRuntime;
  handlers: Record<WriteToolName, WriteHandler>;
  transport: FakeTransport;
  config: WriteConfig;
  token: string;
  ledger: JtiLedger;
  audit: AuditStore;
  invoke: (name: WriteToolName, args: Record<string, unknown>, extra?: Partial<WriteInvocation>) => Promise<ToolResponse>;
  fullFlow: (name: WriteToolName, args: Record<string, unknown>, extra?: Partial<WriteInvocation>) => Promise<{
    preview: ToolResponse; result: ToolResponse; state: string;
  }>;
};

export function writeHarness(overrides: Partial<WriteConfig> = {}, fetchOptions: { tokenEndpointIss?: string } = {}): Harness {
  const config = testWriteConfig(overrides);
  const transport = new FakeTransport();
  const ledger = new JtiLedger();
  const runtime = new WriteRuntime(config, {
    transport, fetchImpl: makeFetch(config, fetchOptions), ledger,
    audit: new AuditStore(config, () => Date.now()),
  });
  const handlers = createWriteHandlers(runtime);
  const token = makeJwt();
  // Round-2 calls need approvals bound to the state they present; mint them when
  // the caller supplies a requestState but no approvals of its own.
  const invocationFor = (args: Record<string, unknown>, extra: Partial<WriteInvocation> = {}): WriteInvocation => {
    const state = extra.requestState;
    const approvals = extra.approvals ?? (state === undefined ? [] : approvalTokensFor(state, config));
    return { raw: args, token, tokenEndpointIss: config.issuer, ...extra, approvals };
  };
  return {
    runtime, handlers, transport, config, token, ledger, audit: runtime.audit,
    invoke: (name, args, extra = {}) => handlers[name]!(args, invocationFor(args, extra)),
    fullFlow: async (name, args, extra = {}) => {
      const preview = await handlers[name]!(args, invocationFor(args, extra));
      const view = preview.structuredContent as { requestState?: string };
      const state = view.requestState ?? '';
      const result = await handlers[name]!(args, invocationFor(args, {
        ...extra, requestState: state, inputResponses: [{ id: 'confirm_write', value: true }],
      }));
      return { preview, result, state };
    },
  };
}

export function resolveTestTarget(project = 'testwiki'): ResolveResult {
  return resolveTarget({ project });
}

/**
 * The write end-to-end suites exercise the registry's write-tool path, which
 * the read-only CI matrix disables with `READ_ONLY_PROFILE=1`. A dedicated
 * write server cannot be built under that profile (by design the override is
 * ignored), so these suites temporarily clear the profile for their own
 * server(s) and restore it afterwards — the mirror image of
 * tests/security/read-only-deployment.test.ts forcing the read-only profile.
 * Returns a restore function for `afterAll`.
 */
export function forceWriteProfileEnv(): () => void {
  const savedReadOnly = process.env['READ_ONLY_PROFILE'];
  const savedWritesEnabled = process.env['MCP_WRITES_ENABLED'];
  delete process.env['READ_ONLY_PROFILE'];
  delete process.env['MCP_WRITES_ENABLED'];
  return () => {
    if (savedReadOnly === undefined) delete process.env['READ_ONLY_PROFILE'];
    else process.env['READ_ONLY_PROFILE'] = savedReadOnly;
    if (savedWritesEnabled === undefined) delete process.env['MCP_WRITES_ENABLED'];
    else process.env['MCP_WRITES_ENABLED'] = savedWritesEnabled;
  };
}
