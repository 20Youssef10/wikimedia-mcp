import { describe, expect, it } from 'vitest';
import { TOOL_NAMES, activeToolNames } from '../../src/server/tools/registry.js';
import { WRITE_ANNOTATIONS, WRITE_SCOPES as CAPABILITY_SCOPES, WRITE_TOOL_NAMES } from '../../src/write/constants.js';
import { hasGenuineSignedRecord, loadWriteConfig, WRITES_SIGNOFF_PATH } from '../../src/write/config.js';
import { sinkKindFromConfig } from '../../src/write/audit-sink.js';
import { approvalTokensFor } from './harness.js';
import { loadConfig } from '../../src/config.js';
import { AuditStore, canonical, MANDATED_AUDIT_FIELDS } from '../../src/write/audit.js';
import { Capabilities, JtiLedger, RequestStates } from '../../src/write/tokens.js';
import { writeHarness, makeJwt, testWriteConfig } from './harness.js';
import type { ToolResponse } from '../../src/types.js';

const EDIT_ARGS = {
  project: 'testwiki', title: 'Sandbox', text: 'new body', summary: 'automated test',
};
const code = (result: ToolResponse): string =>
  ((result.structuredContent as Record<string, unknown>)['error'] as Record<string, unknown>)?.['code'] as string;
/** Machine-readable approver rejection reason (`self_approval`, `missing`, ...). */
const reason = (result: ToolResponse): string | undefined => {
  const error = (result.structuredContent as Record<string, unknown>)['error'];
  if (error === null || typeof error !== 'object') return undefined;
  const details = (error as Record<string, unknown>)['details'];
  if (details === null || typeof details !== 'object') return undefined;
  const value = (details as Record<string, unknown>)['reason'];
  return typeof value === 'string' ? value : undefined;
};

describe('AC-130 / G5 — enabled default with explicit read-only profile', () => {
  it('registers all five write tools by default and keeps a 23-tool read-only profile', () => {
    for (const name of WRITE_TOOL_NAMES) expect(TOOL_NAMES).toContain(name);
    expect(TOOL_NAMES).toHaveLength(28);
    expect(activeToolNames({ READ_ONLY_PROFILE: '1' })).toHaveLength(23);
    for (const name of WRITE_TOOL_NAMES) expect(activeToolNames({ READ_ONLY_PROFILE: '1' })).not.toContain(name);
    const inert = loadWriteConfig({ USER_AGENT: 'QA/1.0 (https://example.org; qa@example.org)' });
    expect(inert?.enabled).toBe(true);
    expect(inert?.issuer).toBe('');
    expect(loadWriteConfig({ USER_AGENT: 'QA/1.0 (https://example.org; qa@example.org)', READ_ONLY_PROFILE: '1' })).toBeNull();
    const base = loadConfig({ USER_AGENT: 'QA/1.0 (https://example.org; qa@example.org)' });
    expect(Object.keys(base).some((key) => /WRITES?_|MRTR|CAPABILITY|UPLOAD_/i.test(key))).toBe(false);
  });
});

describe('AC-131 / G2+G10 — fail-closed write configuration', () => {
  const baseEnv: NodeJS.ProcessEnv = {
    USER_AGENT: 'QA/1.0 (https://example.org; qa@example.org)',
    MCP_WRITES_ENABLED: 'true', MCP_WRITE_GATES_SIGNED: 'true',
    MCP_WRITE_KILL_SWITCH: 'released',
    MCP_WRITE_OAUTH_ISSUER: 'https://issuer.example', MCP_WRITE_OAUTH_AUDIENCE: 'aud',
    MCP_WRITE_OAUTH_CIMD_URL: 'https://issuer.example/cimd',
    MCP_WRITE_OAUTH_CLIENT_ID: 'client', MCP_WRITE_OAUTH_TOKEN_ENDPOINT: 'https://issuer.example/token',
    MCP_WRITE_OAUTH_SCOPES: 'edit', MCP_WRITE_TOKEN_STORE: 'store:write',
    MCP_WRITE_TOKEN_REVOCATION_ENDPOINT: 'https://issuer.example/revoke',
    MCP_MRTR_SECRET: 'm'.repeat(40), MCP_CAPABILITY_SECRET: 'c'.repeat(40),
    MCP_WRITE_ALLOWED_PROJECTS: 'testwiki', MCP_WRITE_AUDIT_SINK: 'memory:test',
    MCP_WRITE_AUDIT_HMAC_SECRET: 'a'.repeat(40), MCP_WRITE_APPROVER_IDS: 'a,b',
    MCP_WRITE_APPROVER_SECRETS: 'a=a-secret-0123456789,b=b-secret-0123456789',
    MCP_UPLOAD_TOU_SIGNED_BY: 'Some Person (Role, 2026-11-21)',
    MCP_REQUIRE_ORIGIN: 'true', MCP_REQUIRE_CSRF: 'true',
    MCP_ALLOWED_ORIGINS: 'https://console.example', MCP_ALLOWED_HOSTS: '127.0.0.1',
    MCP_CSRF_SECRET: 's'.repeat(24),
  };
  const present = () => true;
  const signed = { signoffPresent: present, genuineSignedRecord: present, genuineUploadSignoff: present };

  it('boots with a complete signed, test-only configuration', () => {
    expect(loadWriteConfig(baseEnv, signed)?.enabled).toBe(true);
  });

  it('H-7: refuses an unsigned gate record even when the file exists and MCP_WRITE_GATES_SIGNED=true', () => {
    // The genuine-signature default is strict; the repository's own signoff.md is explicitly unsigned.
    expect(() => loadWriteConfig(baseEnv, { signoffPresent: present })).toThrow(/signed gate record/);
    expect(hasGenuineSignedRecord(WRITES_SIGNOFF_PATH)).toBe(false);
  });

  it('M-9: rejects an unknown audit sink and M-14: an upload sign-off without a matching signature', () => {
    expect(() => loadWriteConfig({ ...baseEnv, MCP_WRITE_AUDIT_SINK: 'typo' }, signed)).toThrow(/MCP_WRITE_AUDIT_SINK/);
    expect(() => loadWriteConfig(baseEnv, { ...signed, genuineUploadSignoff: () => false })).toThrow(/ToU/);
    expect(sinkKindFromConfig('typo')).toBeNull();
    expect(sinkKindFromConfig('memory:test')).toBe('local-noop');
  });

  it('M-5: requires a secret for every configured approver', () => {
    expect(() => loadWriteConfig({ ...baseEnv, MCP_WRITE_APPROVER_IDS: 'a,b,c' }, signed)).toThrow(/approver 'c'/);
    expect(() => loadWriteConfig({ ...baseEnv, MCP_WRITE_APPROVER_SECRETS: 'a=short,b=b-secret-0123456789' }, signed)).toThrow(/at least 16/);
    expect(() => loadWriteConfig({ ...baseEnv, MCP_WRITE_APPROVER_SECRETS: undefined }, signed)).toThrow(/MCP_WRITE_APPROVER_SECRETS/);
  });
  it('fails on missing keys, unsigned gates, released kill switch, wildcard scopes and weak secrets', () => {
    const absent = { ...baseEnv };
    delete absent.MCP_WRITE_AUDIT_SINK;
    expect(() => loadWriteConfig(absent, signed)).toThrow();
    expect(() => loadWriteConfig({ ...baseEnv, MCP_WRITE_GATES_SIGNED: 'false', MCP_WRITE_KILL_SWITCH: 'engaged' }, signed)).toThrow();
    expect(() => loadWriteConfig({ ...baseEnv, MCP_WRITE_GATES_SIGNED: 'false' }, signed)).toThrow();
    expect(() => loadWriteConfig({ ...baseEnv, MCP_WRITE_OAUTH_SCOPES: 'edit,*' }, signed)).toThrow();
    expect(() => loadWriteConfig({ ...baseEnv, MCP_MRTR_SECRET: 'short' }, signed)).toThrow();
    expect(() => loadWriteConfig({ ...baseEnv, MCP_REQUIRE_ORIGIN: 'false' }, signed)).toThrow();
    expect(() => loadWriteConfig({ ...baseEnv, MCP_REQUIRE_CSRF: 'false' }, signed)).toThrow();
    expect(() => loadWriteConfig(baseEnv, { ...signed, signoffPresent: () => false })).toThrow();
    expect(() => loadWriteConfig({ ...baseEnv, MCP_WRITE_AUDIT_RETENTION_DAYS: '100' }, signed)).toThrow();
    expect(() => loadWriteConfig({ ...baseEnv, MCP_WRITE_ALLOWED_PROJECTS: 'enwiki' }, signed)).toThrow();
  });
});

describe('AC-132 — destructive annotations and group separation', () => {
  it('declares readOnlyHint:false, destructiveHint:true and non-idempotent', () => {
    expect(WRITE_ANNOTATIONS).toEqual({
      readOnlyHint: false, destructiveHint: true, openWorldHint: true, idempotentHint: false,
    });
    for (const name of WRITE_TOOL_NAMES) expect(name).not.toBe('get_recent_changes');
  });
});

describe('AC-133 / G2 — RFC 9207 issuer binding and CIMD pinning', () => {
  it('rejects foreign/missing/non-HTTPS iss, wrong aud, bad signature and expiry', async () => {
    const cases = [
      [{ tokenEndpointIss: 'https://evil.example' }, {}],
      [{}, { iss: 'https://evil.example' }],
      [{}, { aud: 'wrong' }],
      [{}, { exp: Math.floor(Date.now() / 1000) - 10 }],
      [{}, { iss: 'http://issuer.example' }],
    ] as const;
    for (const [fetchOpts, jwtOpts] of cases) {
      const h = writeHarness({}, fetchOpts);
      const result = await h.invoke('edit_page', EDIT_ARGS, {
        token: makeJwt({ ...jwtOpts }),
        ...('tokenEndpointIss' in fetchOpts ? { tokenEndpointIss: fetchOpts.tokenEndpointIss } : {}),
      });
      expect(['invalid_issuer', 'authentication_required']).toContain(code(result));
      expect(h.transport.mutations).toHaveLength(0);
    }
    const badSig = writeHarness();
    const tampered = `${badSig.token.slice(0, -4)}AAAA`;
    expect(code(await badSig.invoke('edit_page', EDIT_ARGS, { token: tampered }))).toBe('authentication_required');
  });
});

describe('AC-134 / G2 — least-privilege scope map', () => {
  it('rejects a token without the mapped scope and rejects unknown scopes at boot', async () => {
    expect(CAPABILITY_SCOPES).toEqual({
      edit_page: 'edit', protect_page: 'protect', move_page: 'move', delete_page: 'delete', upload_file: 'upload',
    });
    const h = writeHarness();
    const result = await h.invoke('edit_page', EDIT_ARGS, { token: makeJwt({ scope: 'protect' }) });
    expect(code(result)).toBe('insufficient_scope');
    expect(h.transport.mutations).toHaveLength(0);
  });
});

describe('AC-135 / G2+T-04 — no token in tool arguments or output', () => {
  it('rejects token/confirmation/host arguments and keeps the bearer out of all output', async () => {
    for (const key of ['token', 'confirmation', 'credential', 'host', 'api_url']) {
      const h = writeHarness();
      const result = await h.invoke('edit_page', { ...EDIT_ARGS, [key]: 'secret-value' });
      expect(code(result)).toBe('validation_error');
      expect(JSON.stringify(result)).not.toContain('secret-value');
      expect(h.transport.mutations).toHaveLength(0);
    }
    const unauth = writeHarness();
    const result = await unauth.invoke('edit_page', { project: 'enwiki', title: 'Sandbox', text: 'x', summary: 'x' }, {
      token: '',
    });
    expect(code(result)).toBe('authentication_required');
    expect(JSON.stringify(result)).not.toContain(unauth.token);
  });
});

describe('AC-136 / G3 — preview-only first round', () => {
  it('returns input_required with confirm_write, exact prompt and a signed state, no mutation', async () => {
    const h = writeHarness();
    const result = await h.invoke('edit_page', EDIT_ARGS);
    const view = result.structuredContent as Record<string, unknown>;
    expect(view['resultType']).toBe('input_required');
    const request = (view['inputRequests'] as Array<Record<string, unknown>>)[0]!;
    expect(request['id']).toBe('confirm_write');
    expect(JSON.stringify(request['prompt'])).toContain('Sandbox');
    expect(JSON.stringify(request['prompt'])).toContain('automated test');
    expect(String(view['requestState']).startsWith('~')).toBe(true);
    expect(view['audit_event_id']).toBeDefined();
    expect(h.transport.mutations).toHaveLength(0);
  });
});

describe('AC-137 / G3 — forged, replayed, expired and mismatched requestState', () => {
  it('rejects all confirmation failures with zero outbound write', async () => {
    const h = writeHarness();
    const { state } = await h.fullFlow('edit_page', { ...EDIT_ARGS, dry_run: true });
    const denied = await h.invoke('edit_page', EDIT_ARGS, {
      requestState: state, inputResponses: [{ id: 'confirm_write', value: true }],
    });
    expect(code(denied)).toBe('confirmation_invalid');
    for (const raw of ['~forged.payload', 'plain', '']) {
      const result = await h.invoke('edit_page', EDIT_ARGS, {
        requestState: raw, inputResponses: [{ id: 'confirm_write', value: true }],
      });
      expect(code(result)).toBe('confirmation_invalid');
    }
    const missing = await h.invoke('edit_page', EDIT_ARGS, { requestState: state });
    expect(code(missing)).toBe('confirmation_invalid');
    const nonAffirmative = writeHarness();
    const preview = await nonAffirmative.invoke('edit_page', EDIT_ARGS);
    const s2 = (preview.structuredContent as Record<string, unknown>)['requestState'] as string;
    expect(code(await nonAffirmative.invoke('edit_page', EDIT_ARGS, {
      requestState: s2, inputResponses: [{ id: 'confirm_write', value: false }],
    }))).toBe('confirmation_required');
    expect(h.transport.mutations).toHaveLength(0);
  });

  it('binds state to actor, tool, target and params hash via signed claims', () => {
    const ledger = new JtiLedger();
    const states = new RequestStates('m'.repeat(40), 120, ledger, () => 1000);
    const payload = {
      actor: { tenant: 't', sub: 's', client_id_hash: 'c' }, tool: 'edit_page',
      target: { source: 'wikipedia:en', namespace: 0, title: 'Sandbox' },
      params_hash: 'abc', base_revision: 1, approvals: [],
    };
    const raw = states.issue(payload);
    expect(() => states.verify(raw, { ...payload, tool: 'delete_page' })).toThrow();
    expect(() => states.verify(raw, { ...payload, params_hash: 'def' })).toThrow();
    expect(() => states.verify(raw, { ...payload, actor: { ...payload.actor, sub: 'other' } })).toThrow();
    expect(states.verify(raw, payload).jti).toBeTruthy();
  });
});

describe('AC-138 / G3 — target re-validation closes the TOCTOU gap', () => {
  it('returns target_changed when the revision moves after preview', async () => {
    const h = writeHarness();
    const preview = await h.invoke('edit_page', { ...EDIT_ARGS, base_revision: 100 });
    const state = (preview.structuredContent as Record<string, unknown>)['requestState'] as string;
    h.transport.revision = 101;
    const result = await h.invoke('edit_page', { ...EDIT_ARGS, base_revision: 100 }, {
      requestState: state, inputResponses: [{ id: 'confirm_write', value: true }],
    });
    expect(code(result)).toBe('target_changed');
    expect(h.transport.mutations).toHaveLength(0);
  });
});

describe('AC-139 / G7 — dry-run', () => {
  it('returns a complete would-change result without mutating', async () => {
    const h = writeHarness();
    const { preview, result } = await h.fullFlow('edit_page', { ...EDIT_ARGS, dry_run: true });
    expect((preview.structuredContent as Record<string, unknown>)['resultType']).toBe('input_required');
    expect(result.structuredContent).toMatchObject({
      resultType: 'complete', executed: false, would_change: true, action: 'edit', base_revision: 100,
    });
    expect(String((result.structuredContent as Record<string, unknown>)['diff'])).toContain('+new body');
    expect(h.transport.mutations).toHaveLength(0);
  });
});

describe('AC-140 / G4 — capability scoping and replay', () => {
  it('rejects cross-target, cross-actor, cross-tool, expired and replayed capability tokens', () => {
    const ledger = new JtiLedger();
    const caps = new Capabilities('c'.repeat(40), 300, ledger, () => 1000);
    const claims = {
      actor: { tenant: 't', sub: 's', client_id_hash: 'c' }, tool: 'edit_page',
      target: { source: 'wikipedia:en', namespace: 0, title: 'Sandbox' },
      scope: 'edit', base_revision: 1, content_hash: 'sha256:x', approvals: [],
    };
    const raw = caps.issue(claims);
    expect(() => caps.verify(raw, { ...claims, target: { ...claims.target, title: 'Other' } })).toThrow();
    expect(() => caps.verify(raw, { ...claims, actor: { ...claims.actor, sub: 'other' } })).toThrow();
    expect(() => caps.verify(raw, { ...claims, tool: 'delete_page' })).toThrow();
    expect(caps.verify(raw, claims).jti).toBeTruthy();
    expect(() => caps.verify(raw, claims)).toThrow();

    const deniedRaw = caps.issue(claims);
    ledger.deny(JSON.parse(Buffer.from(deniedRaw.slice(1).split('.')[0]!, 'base64url').toString())['jti'] as string);
    expect(() => caps.verify(deniedRaw, claims)).toThrow();
  });
});

describe('AC-141 / G4 — blast-radius limits', () => {
  it('rejects disallowed project, oversized text, and per-actor quota with no mutation', async () => {
    const disallowed = writeHarness();
    expect(code(await disallowed.invoke('edit_page', { ...EDIT_ARGS, project: 'enwiki' }))).toBe('blast_radius_exceeded');
    const oversize = writeHarness({ maxBytesPerEdit: 4 });
    expect(code(await oversize.invoke('edit_page', EDIT_ARGS))).toBe('blast_radius_exceeded');
    const quota = writeHarness({ maxEditsPerSession: 0 });
    const { result } = await quota.fullFlow('edit_page', EDIT_ARGS);
    expect(code(result)).toBe('blast_radius_exceeded');
    for (const h of [disallowed, oversize]) expect(h.transport.mutations).toHaveLength(0);
  });
});

describe('AC-142 / G4+G12 — kill switch and jti deny-list', () => {
  it('halts at preview, capability issue and execution and revokes a single capability', async () => {
    const halted = writeHarness({ killSwitch: 'engaged' });
    expect(code(await halted.invoke('edit_page', EDIT_ARGS))).toBe('write_halted');
    expect(halted.transport.mutations).toHaveLength(0);
    const ledger = new JtiLedger();
    const caps = new Capabilities('c'.repeat(40), 300, ledger, () => Date.now());
    const claims = {
      actor: { tenant: 't', sub: 's', client_id_hash: 'c' }, tool: 'edit_page',
      target: { source: 'wikipedia:en', namespace: 0, title: 'Sandbox' },
      scope: 'edit', base_revision: 1, content_hash: 'sha256:x', approvals: [],
    };
    const raw = caps.issue(claims);
    const jti = (JSON.parse(Buffer.from(raw.slice(1).split('.')[0]!, 'base64url').toString()) as { jti: string }).jti;
    ledger.deny(jti);
    expect(() => caps.verify(raw, claims)).toThrow();
  });
});

describe('AC-143 / G6 — audit fields on every attempt', () => {
  it('emits all mandated fields and matches the request correlation id', async () => {
    const h = writeHarness();
    const preview = await h.invoke('edit_page', EDIT_ARGS, { correlationId: 'req-123' });
    const event = h.audit.all[0]!;
    expect(canonical(event)).toContain('req-123');
    for (const field of [
      'event_id', 'timestamp', 'actor', 'tool', 'action', 'target', 'base_revision', 'new_revision',
      'diff_hash', 'content_hash', 'confirmation_id', 'capability_id', 'approvals', 'outcome',
      'error_code', 'correlation_id', 'token_id', 'origin', 'prev_hash', 'record_hash',
    ]) expect(event).toHaveProperty(field);
    expect(JSON.stringify(event)).not.toContain(h.token);
    expect((preview.structuredContent as Record<string, unknown>)['audit_event_id']).toBe(event.event_id);
    expect(h.audit.verify()).toBeNull();
  });

  it('refuses to append an event that lacks a mandated field', () => {
    const config = testWriteConfig();
    const store = new AuditStore(config);
    const complete: Parameters<typeof store.append>[0] = {
      event_id: 'e1', timestamp: '2026-11-21T17:20:00Z',
      actor: { issuer: config.issuer, sub_hash: 'x', tenant: 't', client_id_hash: 'y' },
      tool: 'edit_page', action: 'edit', target: { source: 'wikipedia:en', namespace: 0, title: 'Sandbox' },
      base_revision: null, new_revision: null, diff_hash: null, content_hash: null,
      confirmation_id: null, capability_id: null, approvals: [], outcome: 'previewed',
      error_code: null, correlation_id: 'r', token_id: 'none', origin: 'stdio',
    };
    expect(() => store.append(complete)).not.toThrow();
    for (const field of MANDATED_AUDIT_FIELDS) {
      // event_id, timestamp, prev_hash and record_hash are generated by the store.
      if (['event_id', 'timestamp', 'prev_hash', 'record_hash'].includes(field)) continue;
      const partial = { ...complete } as Record<string, unknown>;
      delete partial[field];
      // `outcome` and `approvals` are validated/copied before the field check;
      // either way the event is refused rather than persisted incomplete.
      expect(() => store.append(partial as unknown as Parameters<typeof store.append>[0])).toThrow();
    }
    for (const field of ['actor', 'target', 'diff_hash', 'content_hash', 'correlation_id', 'token_id']) {
      const partial = { ...complete } as Record<string, unknown>;
      delete partial[field];
      expect(() => store.append(partial as unknown as Parameters<typeof store.append>[0]))
        .toThrow(`missing mandated field '${field}'`);
    }
    expect(store.all).toHaveLength(1);
  });
});

describe('AC-144 / G6 — tamper evidence and retention', () => {
  it('detects edit, deletion and reordering; retention >= 365 and a daily anchor', () => {
    const config = testWriteConfig();
    const anchored: unknown[] = [];
    const store = new AuditStore(config, () => Date.parse('2026-11-21T17:20:00Z'), { kind: 'local-noop', write: (envelope) => anchored.push(envelope.anchor) });
    const base = {
      actor: { issuer: config.issuer, sub_hash: 'x', tenant: 't', client_id_hash: 'y' },
      tool: 'edit_page', action: 'edit', target: { source: 'wikipedia:en', namespace: 0, title: 'Sandbox' },
      base_revision: null, new_revision: null, diff_hash: null, content_hash: null,
      confirmation_id: null, capability_id: null, approvals: [], outcome: 'executed',
      error_code: null, correlation_id: 'r', token_id: 't', origin: 'stdio',
    };
    store.append(base);
    store.append(base);
    expect(store.verify()).toBeNull();
    expect(store.retentionDays).toBeGreaterThanOrEqual(365);
    expect(store.anchorDaily()).not.toBeNull();
    expect(anchored).toHaveLength(1);

    const edited = new AuditStore(config, () => Date.now());
    edited.append(base); edited.append(base);
    edited.mutable[0]!.tool = 'delete_page';
    expect(edited.verify()).toBe(0);

    const deleted = new AuditStore(config, () => Date.now());
    deleted.append(base); deleted.append(base);
    deleted.mutable.splice(1, 1);
    const anchoredHead = deleted.head;
    deleted.mutable.pop();
    expect(deleted.verifyHead(anchoredHead)).toBe(false);

    const reordered = new AuditStore(config, () => Date.now());
    reordered.append(base); reordered.append({ ...base, correlation_id: 'r2' });
    const [first, second] = reordered.mutable;
    reordered.mutable[0] = second!; reordered.mutable[1] = first!;
    expect(reordered.verify()).toBe(0);
  });
});

describe('AC-145 / G11 — two distinct approvers', () => {
  it('blocks self-approval and a single approver for high-impact tools', async () => {
    for (const [tool, args] of [
      ['delete_page', { project: 'testwiki', title: 'Sandbox', reason: 'test', base_revision: 100 }],
      ['protect_page', { project: 'testwiki', title: 'Sandbox', protections: [{ type: 'edit', level: 'sysop', expiry: 'infinite' }], reason: 'test' }],
    ] as const) {
      // One valid approver token is insufficient: the count gate rejects with
      // the machine-readable `missing` reason before any token is trusted.
      const single = writeHarness({}, {});
      const singlePreview = await single.invoke(tool, args);
      const singleState = (singlePreview.structuredContent as { requestState: string }).requestState;
      const oneApprover = await single.invoke(tool, args, {
        requestState: singleState,
        inputResponses: [{ id: 'confirm_write', value: true }],
        approvals: approvalTokensFor(singleState, single.config, ['approver-a']),
      });
      expect(code(oneApprover)).toBe('approval_required');
      expect(reason(oneApprover)).toBe('missing');
      expect(single.transport.mutations).toHaveLength(0);

      // QA M2 — self-approval must be reached (not masked by state_mismatch).
      // The requester JWT subject is `approver-a`, and that SAME token drives
      // BOTH the preview and round 2 so the signed state's actor binding matches.
      // Both approval tokens are minted over the ONE state returned by that
      // preview; the first is approver-a's own token, the second is the distinct
      // approver-b token (so the only violation is self-approval, not count).
      const self = writeHarness({}, {});
      const requesterToken = makeJwt({ sub: 'approver-a' });
      const selfPreview = await self.invoke(tool, args, { token: requesterToken });
      const selfState = (selfPreview.structuredContent as { requestState: string }).requestState;
      const selfApproved = await self.invoke(tool, args, {
        token: requesterToken,
        requestState: selfState,
        inputResponses: [{ id: 'confirm_write', value: true }],
        approvals: approvalTokensFor(selfState, self.config),
      });
      expect(code(selfApproved)).toBe('approval_required');
      expect(reason(selfApproved)).toBe('self_approval');
      expect(self.transport.mutations).toHaveLength(0);
    }
  });
});

