import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  RECENT_CHANGES_CURSOR_GRACE_MS,
  RECENT_CHANGES_MAX_HOPS,
} from './constants.js';
import { throwGroupD } from './errors.js';

/** Env key for a shared cursor key in multi-worker HTTP deployments (>= 16 characters). */
export const CURSOR_SECRET_ENV = 'MCP_CURSOR_SECRET';
let processKey: Buffer | undefined;

/**
 * M-24: cursors are HMAC-signed so a client cannot rewrite their bounds (hop
 * counter, frozen window end). The key is `MCP_CURSOR_SECRET` when configured,
 * otherwise a random per-process key (cursors then do not survive a restart or
 * cross workers; the caller simply starts a fresh window).
 */
function cursorKey(): Buffer {
  const configured = process.env[CURSOR_SECRET_ENV];
  if (configured !== undefined && configured.length >= 16) return Buffer.from(configured, 'utf8');
  processKey ??= randomBytes(32);
  return processKey;
}

function signature(body: string): string {
  return createHmac('sha256', cursorKey()).update(body).digest('base64url');
}

export type CursorPayload = {
  v: 1;
  end: string;
  rc: string;
  h: number;
  q: string;
};

/**
 * Filter/window hash: first 16 hex chars of SHA-256 over the canonical JSON of
 * {source, namespace, applied_limit, requested_seconds, include_bots, change_types}.
 * Keys are sorted; absent change_types is represented as null. This is a
 * correctness guard against filter mixing, not a security boundary.
 */
export function queryHash(query: {
  source: string;
  namespace: number;
  applied_limit: number;
  requested_seconds: number;
  include_bots: boolean;
  change_types: readonly string[] | null;
}): string {
  const canonical = JSON.stringify({
    applied_limit: query.applied_limit,
    change_types: query.change_types,
    include_bots: query.include_bots,
    namespace: query.namespace,
    requested_seconds: query.requested_seconds,
    source: query.source,
  });
  return createHash('sha256').update(canonical).digest('hex').slice(0, 16);
}

export function encodeCursor(payload: CursorPayload): string {
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  return `~${body}.${signature(body)}`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Decode + fully validate a cursor BEFORE any outbound request. */
export function decodeCursor(
  raw: string,
  context: { now: number; requested_seconds: number; expected_q: string },
): CursorPayload {
  if (raw.length < 2 || raw.length > 1024 || !raw.startsWith('~')) {
    throwGroupD('invalid_cursor', 'The continuation cursor is malformed.', { details: { reason: 'format' } });
  }
  const [body, mac, ...extra] = raw.slice(1).split('.');
  const supplied = mac === undefined ? Buffer.alloc(0) : Buffer.from(mac, 'base64url');
  const expected = body === undefined ? Buffer.alloc(0) : Buffer.from(signature(body), 'base64url');
  if (body === undefined || extra.length > 0 || supplied.length !== expected.length
    || !timingSafeEqual(supplied, expected)) {
    throwGroupD('invalid_cursor', 'The continuation cursor signature is invalid.', { details: { reason: 'signature' } });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    throwGroupD('invalid_cursor', 'The continuation cursor is malformed.', { details: { reason: 'parse' } });
  }
  if (!isPlainObject(parsed)) {
    throwGroupD('invalid_cursor', 'The continuation cursor is malformed.', { details: { reason: 'shape' } });
  }
  const { v, end, rc, h, q } = parsed;
  if (v !== 1 || typeof end !== 'string' || typeof rc !== 'string' || rc.length === 0 || rc.length > 512
      || typeof h !== 'number' || !Number.isInteger(h) || typeof q !== 'string' || !/^[0-9a-f]{16}$/.test(q)) {
    throwGroupD('invalid_cursor', 'The continuation cursor has an unsupported version or payload.', {
      details: { reason: 'fields' },
    });
  }
  const endMs = Date.parse(end);
  if (!Number.isFinite(endMs) || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(end)) {
    throwGroupD('invalid_cursor', 'The continuation cursor has an invalid frozen window end.', {
      details: { reason: 'end' },
    });
  }
  if (h < 1 || h > RECENT_CHANGES_MAX_HOPS) {
    throwGroupD('invalid_cursor', 'The continuation cursor exceeds the hop limit.', {
      details: { reason: 'hops', hops: h, max_hops: RECENT_CHANGES_MAX_HOPS },
    });
  }
  if (context.now - endMs > context.requested_seconds * 1000 + RECENT_CHANGES_CURSOR_GRACE_MS) {
    throwGroupD('invalid_cursor', 'The continuation cursor has expired.', { details: { reason: 'expired' } });
  }
  if (endMs > context.now + RECENT_CHANGES_CURSOR_GRACE_MS) {
    throwGroupD('invalid_cursor', 'The continuation cursor window ends in the future.', { details: { reason: 'future' } });
  }
  if (q !== context.expected_q) {
    throwGroupD('invalid_cursor', 'The continuation cursor does not match the supplied filters.', {
      details: { reason: 'filter_mismatch' },
    });
  }
  return { v: 1, end, rc, h, q };
}
