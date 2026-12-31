import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { canonical } from './audit.js';
import { throwWrite } from './errors.js';

export type ActorBinding = { tenant: string; sub: string; client_id_hash: string };
export type TargetBinding = { source: string; namespace: number; title: string };

function sign(secret: string, payload: string): string {
  return createHmac('sha256', secret).update(payload).digest('base64url');
}
function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}
function encode(secret: string, payload: object): string {
  const body = Buffer.from(canonical(payload), 'utf8').toString('base64url');
  return `~${body}.${sign(secret, body)}`;
}
function decode<T>(raw: string, secret: string, label: 'confirmation_invalid' | 'capability_invalid'): T {
  if (typeof raw !== 'string' || !raw.startsWith('~')) {
    throwWrite(label, `The ${label === 'confirmation_invalid' ? 'confirmation state' : 'capability token'} is malformed.`);
  }
  const [body, mac, ...extra] = raw.slice(1).split('.');
  if (body === undefined || mac === undefined || extra.length > 0 || !safeEqual(mac, sign(secret, body))) {
    throwWrite(label, `The ${label === 'confirmation_invalid' ? 'confirmation state' : 'capability token'} signature is invalid.`);
  }
  try {
    return JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as T;
  } catch {
    throwWrite(label, `The ${label === 'confirmation_invalid' ? 'confirmation state' : 'capability token'} is malformed.`);
  }
}

/**
 * Single-use jti ledger with an independently managed deny-list (G3/G4/G12).
 *
 * Entries older than `retentionMs` can no longer be presented: every state or
 * capability that carries them has expired. Pruning them keeps the ledger
 * bounded for a long-running server (M-22) without weakening replay protection.
 */
export class JtiLedger {
  private readonly used = new Map<string, number>();
  private readonly denied = new Map<string, number>();
  /** Prune once this many entries have accumulated. */
  private static readonly PRUNE_THRESHOLD = 512;

  constructor(private readonly retentionMs: number = 900_000) {
    if (!Number.isFinite(retentionMs) || retentionMs <= 0) throw new RangeError('jti retention must be a positive number');
  }

  private prune(now: number): void {
    if (this.used.size < JtiLedger.PRUNE_THRESHOLD && this.denied.size < JtiLedger.PRUNE_THRESHOLD) return;
    for (const [jti, at] of this.used) if (now - at > this.retentionMs) this.used.delete(jti);
    for (const [jti, at] of this.denied) if (now - at > this.retentionMs) this.denied.delete(jti);
  }

  consume(jti: string, now: number = Date.now()): boolean {
    this.prune(now);
    if (this.denied.has(jti) || this.used.has(jti)) return false;
    this.used.set(jti, now);
    return true;
  }
  deny(jti: string, now: number = Date.now()): void { this.prune(now); this.denied.set(jti, now); }
  isDenied(jti: string): boolean { return this.denied.has(jti); }
  get size(): number { return this.used.size; }
}

export type RequestStatePayload = {
  v: 1;
  actor: ActorBinding;
  tool: string;
  target: TargetBinding;
  params_hash: string;
  base_revision: number | null;
  approvals: string[];
  jti: string;
  iat: number;
  exp: number;
};

/** G3: signed, single-use, actor/tool/target/params-bound MRTR requestState. */
export class RequestStates {
  constructor(
    private readonly secret: string,
    private readonly ttlSeconds: number,
    readonly ledger: JtiLedger,
    private readonly clock: () => number = Date.now,
  ) {}

  issue(input: Omit<RequestStatePayload, 'v' | 'jti' | 'iat' | 'exp'>): string {
    const now = this.clock();
    return encode(this.secret, {
      ...input, v: 1, jti: randomUUID(), iat: now, exp: now + this.ttlSeconds * 1000,
    } satisfies RequestStatePayload);
  }

  verify(
    raw: string,
    expected: Pick<RequestStatePayload, 'actor' | 'tool' | 'target' | 'params_hash'>,
  ): RequestStatePayload {
    const state = decode<RequestStatePayload>(raw, this.secret, 'confirmation_invalid');
    const now = this.clock();
    if (state.v !== 1 || typeof state.jti !== 'string' || typeof state.exp !== 'number'
        || now > state.exp || now < (state.iat ?? 0)) {
      throwWrite('confirmation_invalid', 'The confirmation state has expired or is invalid.');
    }
    if (canonical(state.actor) !== canonical(expected.actor) || state.tool !== expected.tool
        || canonical(state.target) !== canonical(expected.target) || state.params_hash !== expected.params_hash) {
      throwWrite('confirmation_invalid', 'The confirmation state is bound to different inputs.');
    }
    if (!this.ledger.consume(state.jti, now)) {
      throwWrite('confirmation_invalid', 'The confirmation state has already been used or revoked.');
    }
    return state;
  }
}

export type CapabilityClaims = {
  v: 1;
  actor: ActorBinding;
  tool: string;
  target: TargetBinding;
  scope: string;
  base_revision: number | null;
  content_hash: string | null;
  exp: number;
  iat: number;
  jti: string;
  nonce: string;
  approvals: string[];
};

/** G4: signed, scoped, expiry-bound capability token, issued after confirmation. */
export class Capabilities {
  constructor(
    private readonly secret: string,
    private readonly ttlSeconds: number,
    readonly ledger: JtiLedger,
    private readonly clock: () => number = Date.now,
  ) {}

  issue(input: Omit<CapabilityClaims, 'v' | 'jti' | 'iat' | 'exp' | 'nonce'>): string {
    const now = this.clock();
    return encode(this.secret, {
      ...input, v: 1, jti: randomUUID(), nonce: randomUUID(), iat: now, exp: now + this.ttlSeconds * 1000,
    } satisfies CapabilityClaims);
  }

  verify(
    raw: string,
    expected: Pick<CapabilityClaims, 'actor' | 'tool' | 'target' | 'scope'>
      & Partial<Pick<CapabilityClaims, 'content_hash' | 'base_revision' | 'approvals'>>,
  ): CapabilityClaims {
    const claims = decode<CapabilityClaims>(raw, this.secret, 'capability_invalid');
    const now = this.clock();
    if (claims.v !== 1 || typeof claims.jti !== 'string' || now > claims.exp || now < (claims.iat ?? 0)) {
      throwWrite('capability_invalid', 'The capability token has expired or is invalid.');
    }
    if (canonical(claims.actor) !== canonical(expected.actor) || claims.tool !== expected.tool
        || canonical(claims.target) !== canonical(expected.target) || claims.scope !== expected.scope) {
      throwWrite('capability_invalid', 'The capability token is scoped to another actor, tool, target or scope.');
    }
    // L-13: the capability is bound to the exact content, base revision and
    // approvals it was issued for, not only to actor/tool/target/scope.
    if (expected.content_hash !== undefined && claims.content_hash !== expected.content_hash) {
      throwWrite('capability_invalid', 'The capability token was issued for different content.');
    }
    if (expected.base_revision !== undefined && claims.base_revision !== expected.base_revision) {
      throwWrite('capability_invalid', 'The capability token was issued for a different base revision.');
    }
    if (expected.approvals !== undefined && canonical(claims.approvals) !== canonical(expected.approvals)) {
      throwWrite('capability_invalid', 'The capability token was issued for different approvals.');
    }
    if (this.ledger.isDenied(claims.jti) || !this.ledger.consume(claims.jti, now)) {
      throwWrite('capability_invalid', 'The capability token was revoked or already used.');
    }
    return claims;
  }
}
