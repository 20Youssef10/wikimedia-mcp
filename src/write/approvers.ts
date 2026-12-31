import { createHmac, timingSafeEqual } from 'node:crypto';
import { hashPrefix } from './auth.js';

/**
 * WP4 — two-person approval (G11).
 *
 * An approval is a signed token, not a bare identity. Each configured approver
 * holds an approver-specific secret out of band (the editing client never does),
 * and mints a token over the SHA-256 of the preview's `requestState` with
 * `wmcp approve`. The server verifies every token under the secret of the
 * approver named inside it, so a caller that holds only the bearer token cannot
 * assert either approval, and a token minted for one preview cannot be replayed
 * for another. Raw subjects are never stored: only `sha256-prefix:` hashes of
 * the approver id and of the token are emitted for audit fields.
 */

export type ApproverRejectionReason =
  | 'approval_disabled'
  | 'missing'
  | 'unconfigured'
  | 'duplicate'
  | 'self_approval'
  | 'invalid_token'
  | 'expired'
  | 'state_mismatch';

export type ApproverValidation =
  | { ok: true; approvedIds: string[]; hashedIds: string[]; tokenHashes: string[] }
  | { ok: false; reason: ApproverRejectionReason; message: string };

type ApprovalPayload = { a: string; s: string; iat: number; exp: number };

const TOKEN_PREFIX = 'approval.';
/** Clock skew tolerated between an approver's host and the server. */
const SKEW_MS = 60_000;

function mac(payloadB64: string, secret: string): Buffer {
  return createHmac('sha256', secret).update(payloadB64).digest();
}

export type IssueApprovalInput = {
  /** Configured approver id. */
  approver: string;
  /** That approver's secret (held only by the approver and the server). */
  secret: string;
  /** SHA-256 hex of the `requestState` the approver is approving. */
  stateHash: string;
  ttlSeconds?: number;
  now?: () => number;
};

/** Mint an approval token (used by `wmcp approve` on the approver's host). */
export function issueApprovalToken(input: IssueApprovalInput): string {
  if (input.secret.length < 16) throw new Error('approver secret must be at least 16 characters');
  const now = input.now?.() ?? Date.now();
  const payload: ApprovalPayload = {
    a: input.approver, s: input.stateHash,
    iat: now, exp: now + (input.ttlSeconds ?? 900) * 1000,
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  return `${TOKEN_PREFIX}${payloadB64}.${mac(payloadB64, input.secret).toString('base64url')}`;
}

export type VerifyApprovalsInput = {
  tokens: readonly string[] | undefined;
  /** `approverId -> secret` for every configured approver. */
  approverSecrets: Readonly<Record<string, string>>;
  /** Requester subject; an approver may not be the requester. */
  requesterSub?: string;
  /** SHA-256 hex of the `requestState` the tokens must be bound to. */
  stateHash: string;
  /** Longest token lifetime the server accepts. */
  maxTtlSeconds: number;
  /** Deployment switch (`MCP_WRITE_TWO_PERSON_APPROVAL`); `false` fails closed, never disables. */
  enabled?: boolean;
  hash?: (value: string) => string;
  now?: () => number;
};

function reject(reason: ApproverRejectionReason, message: string): ApproverValidation {
  return { ok: false, reason, message };
}

/**
 * Verify at least two distinct configured approvers, neither the requester,
 * each evidenced by a signature-bound, unexpired token for `stateHash`.
 * `enabled: false` never skips the check: it fails closed.
 */
export function verifyApprovals(input: VerifyApprovalsInput): ApproverValidation {
  if (input.enabled === false) {
    return reject('approval_disabled', 'Two-person approval may not be disabled for this tool.');
  }
  const list = input.tokens ?? [];
  if (list.length < 2) {
    return reject('missing', 'Two distinct configured approvers, neither the requester, are required.');
  }
  const now = input.now?.() ?? Date.now();
  const approved: string[] = [];
  const tokenHashes: string[] = [];
  for (const token of list) {
    if (typeof token !== 'string' || !token.startsWith(TOKEN_PREFIX)) {
      return reject('invalid_token', 'An approval token is malformed; approvals must be minted with `wmcp approve`.');
    }
    const [payloadB64, sigB64, ...extra] = token.slice(TOKEN_PREFIX.length).split('.');
    if (payloadB64 === undefined || sigB64 === undefined || extra.length > 0) {
      return reject('invalid_token', 'An approval token is malformed; approvals must be minted with `wmcp approve`.');
    }
    let payload: unknown;
    try {
      payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as unknown;
    } catch {
      return reject('invalid_token', 'An approval token payload is malformed.');
    }
    if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
      return reject('invalid_token', 'An approval token payload is malformed.');
    }
    const { a: approver, s: state, iat, exp } = payload as Partial<ApprovalPayload>;
    if (typeof approver !== 'string' || approver.length === 0 || typeof state !== 'string'
      || typeof iat !== 'number' || typeof exp !== 'number' || !Number.isFinite(iat) || !Number.isFinite(exp)) {
      return reject('invalid_token', 'An approval token payload is malformed.');
    }
    const secret = input.approverSecrets[approver];
    if (secret === undefined) {
      return reject('unconfigured', 'An approver identity is not in the configured allowlist.');
    }
    const supplied = Buffer.from(sigB64, 'base64url');
    const expected = mac(payloadB64, secret);
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      return reject('invalid_token', 'An approval token signature is invalid for the named approver.');
    }
    if (exp <= now || iat > now + SKEW_MS || exp - iat > input.maxTtlSeconds * 1000) {
      return reject('expired', 'An approval token has expired or has an excessive lifetime.');
    }
    if (state !== input.stateHash) {
      return reject('state_mismatch', 'An approval token was issued for a different preview; obtain fresh approvals.');
    }
    if (approved.includes(approver)) {
      return reject('duplicate', 'A repeated approver identity is not two distinct approvers.');
    }
    if (input.requesterSub !== undefined && approver === input.requesterSub) {
      return reject('self_approval', 'The requester may not approve their own request.');
    }
    approved.push(approver);
    tokenHashes.push((input.hash ?? hashPrefix)(token));
  }
  if (approved.length < 2) {
    return reject('missing', 'Two distinct configured approvers, neither the requester, are required.');
  }
  const hash = input.hash ?? hashPrefix;
  return { ok: true, approvedIds: approved, hashedIds: approved.map((id) => hash(id)), tokenHashes };
}
