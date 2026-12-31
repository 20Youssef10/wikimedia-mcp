import { describe, expect, it } from 'vitest';
import { issueApprovalToken, verifyApprovals } from '../../src/write/approvers.js';
import { hashPrefix } from '../../src/write/auth.js';
import { approvalTokensFor, stateHashOf, writeHarness } from './harness.js';

const RAW_A = 'oidc-subject-alpha';
const RAW_B = 'oidc-subject-beta';
const SECRETS: Readonly<Record<string, string>> = {
  [RAW_A]: 'secret-alpha-0123456789abcdef',
  [RAW_B]: 'secret-beta-0123456789abcdef',
  unconfigured: 'secret-other-0123456789abcdef',
};
const STATE = 'a'.repeat(64);
const base = { approverSecrets: SECRETS, stateHash: STATE, maxTtlSeconds: 900 };
const token = (approver: string, overrides: Partial<Parameters<typeof issueApprovalToken>[0]> = {}) =>
  issueApprovalToken({ approver, secret: SECRETS[approver] ?? 'x', stateHash: STATE, ...overrides });
const DELETE_ARGS = { project: 'testwiki', title: 'Sandbox', reason: 'test', base_revision: 100 };

const code = (result: { structuredContent: unknown }): string => {
  const view = result.structuredContent as Record<string, unknown>;
  return ((view['error'] as Record<string, unknown> | undefined)?.['code'] as string) ?? '';
};

describe('WP4 — signed two-person approvals', () => {
  it('fails closed when the deployment switch is off; it never disables the check', () => {
    const tokens = [token(RAW_A), token(RAW_B)];
    const result = verifyApprovals({ tokens, ...base, enabled: false });
    expect(result).toMatchObject({ ok: false, reason: 'approval_disabled' });
  });

  it('accepts two distinct signed approvals and stores only sha256-prefix hashes', () => {
    const tokens = [token(RAW_A), token(RAW_B)];
    const result = verifyApprovals({ tokens, ...base });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.approvedIds).toEqual([RAW_A, RAW_B]);
    expect(result.hashedIds).toEqual([hashPrefix(RAW_A), hashPrefix(RAW_B)]);
    for (const hash of result.hashedIds) expect(hash).toMatch(/^sha256-prefix:[0-9a-f]{8}$/);
    expect(JSON.stringify([result.hashedIds, result.tokenHashes])).not.toContain(RAW_A);
    expect(JSON.stringify([result.hashedIds, result.tokenHashes])).not.toContain(tokens[0]);
  });

  it('rejects duplicate, missing, unconfigured, self, forged, expired and misbound tokens with a reason', () => {
    const now = Date.now();
    const cases: Array<[Parameters<typeof verifyApprovals>[0], string]> = [
      [{ tokens: [token(RAW_A), token(RAW_A)], ...base }, 'duplicate'],
      [{ tokens: [token(RAW_A)], ...base }, 'missing'],
      [{ tokens: [token(RAW_A), issueApprovalToken({ approver: 'mallory', secret: 'mallory-secret-0123456789', stateHash: STATE })], ...base }, 'unconfigured'],
      [{ tokens: [token(RAW_A), token(RAW_B)], ...base, requesterSub: RAW_A }, 'self_approval'],
      // A bare identity is no longer an approval.
      [{ tokens: [RAW_A, RAW_B], ...base }, 'invalid_token'],
      // A token signed with a secret that is not the named approver's is forged.
      [{ tokens: [token(RAW_A), issueApprovalToken({ approver: RAW_B, secret: 'wrong-secret-0123456789', stateHash: STATE })], ...base }, 'invalid_token'],
      [{ tokens: [token(RAW_A), token(RAW_B, { now: () => now - 10_000_000, ttlSeconds: 1 })], ...base }, 'expired'],
      [{ tokens: [token(RAW_A), token(RAW_B, { stateHash: 'b'.repeat(64) })], ...base }, 'state_mismatch'],
    ];
    for (const [input, reason] of cases) {
      const result = verifyApprovals(input);
      expect(result.ok).toBe(false);
      if (result.ok) continue;
      expect(result.reason).toBe(reason);
      expect(result.message.length).toBeGreaterThan(0);
      expect(result).not.toHaveProperty('hashedIds');
    }
  });

  it('fails closed with approval_required on bare, forged, misbound or duplicate approvals and audits only hashes', async () => {
    const h = writeHarness({ approverIds: [RAW_A, RAW_B], approverSecrets: SECRETS });
    const { result } = await h.fullFlow('delete_page', DELETE_ARGS);
    expect(code(result)).toBe('');
    expect(h.transport.mutations.filter((m) => m.action === 'delete')).toHaveLength(1);
    const auditText = JSON.stringify(h.audit.all);
    expect(auditText).not.toContain(RAW_A);
    expect(auditText).not.toContain(RAW_B);
    expect(auditText).toContain('sha256-prefix:');
    expect(h.audit.verify()).toBeNull();

    const attempts: Array<(state: string) => string[]> = [
      () => [RAW_A, RAW_B],                                              // bare identities
      () => approvalTokensFor('c'.repeat(96), h.config),                 // signed for a different preview
      (state) => [token(RAW_A, { stateHash: stateHashOf(state) }), token(RAW_A, { stateHash: stateHashOf(state) })], // one approver twice
      (state) => [
        issueApprovalToken({ approver: RAW_A, secret: SECRETS[RAW_A]!, stateHash: stateHashOf(state) }),
        issueApprovalToken({ approver: RAW_B, secret: 'wrong-secret-0123456789', stateHash: stateHashOf(state) }), // forged
      ],
    ];
    for (const build of attempts) {
      const bad = writeHarness({ approverIds: [RAW_A, RAW_B], approverSecrets: SECRETS });
      const fresh = await bad.invoke('delete_page', DELETE_ARGS);
      const state = (fresh.structuredContent as { requestState: string }).requestState;
      const outcome = await bad.invoke('delete_page', DELETE_ARGS, {
        requestState: state, inputResponses: [{ id: 'confirm_write', value: true }], approvals: build(state),
      });
      expect(code(outcome)).toBe('approval_required');
      expect(bad.transport.mutations).toHaveLength(0);
      expect(bad.audit.all.some((event) => event.outcome === 'denied' && event.error_code === 'approval_required')).toBe(true);
    }
  });

  it('leaves tools that do not require approval unchanged (edit_page ignores approvals)', async () => {
    const h = writeHarness({ approverIds: [RAW_A, RAW_B], approverSecrets: SECRETS });
    const { result } = await h.fullFlow('edit_page', {
      project: 'testwiki', title: 'Sandbox', text: 'new body', summary: 'test',
    }, { approvals: [token(RAW_A), token(RAW_A)] }); // duplicate approvals would fail for a two-person tool
    expect(code(result)).toBe('');
    expect(h.transport.mutations.filter((m) => m.action === 'edit')).toHaveLength(1);
    const editAudit = JSON.stringify(h.audit.all.find((event) => event.outcome === 'executed'));
    expect(editAudit).toContain('"approvals":[]');
  });
});
