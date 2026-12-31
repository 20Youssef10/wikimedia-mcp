import { appendFileSync } from 'node:fs';
import { createHmac, randomUUID } from 'node:crypto';
import type { AnchorEnvelope, AnchorSink } from './audit-sink.js';
import type { WriteConfig } from './config.js';
import { AUDIT_OUTCOMES } from './constants.js';

export type AuditActor = {
  issuer: string;
  sub_hash: string;
  tenant: string;
  client_id_hash: string;
};

export type AuditEvent = {
  event_id: string;
  timestamp: string;
  actor: AuditActor;
  tool: string;
  action: string;
  target: { source: string; namespace: number | null; title: string };
  base_revision: number | null;
  new_revision: number | null;
  diff_hash: string | null;
  content_hash: string | null;
  confirmation_id: string | null;
  capability_id: string | null;
  approvals: string[];
  outcome: string;
  error_code: string | null;
  correlation_id: string;
  token_id: string;
  origin: string;
  prev_hash: string;
  record_hash: string;
};

/** Fields that must be present on every event; `null` when inapplicable. */
export const MANDATED_AUDIT_FIELDS = [
  'event_id', 'timestamp', 'actor', 'tool', 'action', 'target', 'base_revision',
  'new_revision', 'diff_hash', 'content_hash', 'confirmation_id', 'capability_id',
  'approvals', 'outcome', 'error_code', 'correlation_id', 'token_id', 'origin',
  'prev_hash', 'record_hash',
] as const;

export type AuditEventInput = Omit<AuditEvent, 'event_id' | 'timestamp' | 'prev_hash' | 'record_hash'> & {
  event_id?: string;
  timestamp?: string;
};

/** Locale-independent canonical JSON (L-16): keys in code-unit order. */
export function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
}

function hmac(secret: string, value: string): string {
  return createHmac('sha256', secret).update(value).digest('hex');
}

export type AuditAnchor = { date: string; head: string; anchored_at: string };

/** Pretty, newline-terminated export artefact (WORM spec §5). */
export type AuditExport = {
  schema_version: 1;
  exported_at: string;
  /** Records still held in memory (the most recent `maxMemoryRecords`). */
  events: AuditEvent[];
  anchors: AuditAnchor[];
  head: string;
  /** Records that were persisted to the durable log and then evicted from memory. */
  evicted_from_memory: number;
  /** Durable JSONL log path, when persistence is configured. */
  persisted_to: string | null;
};

/** Thrown when a record cannot be written to the durable log. */
export class AuditPersistenceError extends Error {
  constructor(override readonly cause: unknown) {
    super('audit record could not be persisted to the durable log');
    this.name = 'AuditPersistenceError';
  }
}

export type AuditStoreOptions = {
  /**
   * Durable local JSONL log. When set, every record is appended here before it
   * is kept in memory, which bounds the in-memory window without losing history.
   */
  persistPath?: string;
  /** Maximum records retained in memory (default 10 000). */
  maxMemoryRecords?: number;
};

/**
 * Append-only, tamper-evident HMAC hash chain. Records are never mutated in
 * place; verification detects alteration, deletion and reordering. Anchors
 * carry the chain head to the external WORM sink and are re-issued whenever
 * the head has moved since the last anchor (not merely once per day), so a
 * failure of the sink never leaves a phantom anchor behind. Chain verification
 * is automatic on anchor and on export (WP3); the store never claims to
 * implement 365-day retention — that is sink-enforced.
 */
export class AuditStore {
  private records: AuditEvent[] = [];
  readonly anchors: AuditAnchor[] = [];
  private evicted = 0;
  private readonly persistPath: string | null;
  private readonly maxMemoryRecords: number;
  private anchorTimer: NodeJS.Timeout | undefined;

  constructor(
    private readonly config: Pick<WriteConfig, 'auditHmacSecret' | 'auditRetentionDays'>,
    private readonly clock: () => number = Date.now,
    private readonly sink?: AnchorSink,
    options: AuditStoreOptions = {},
  ) {
    this.persistPath = options.persistPath ?? null;
    this.maxMemoryRecords = Math.max(1, options.maxMemoryRecords ?? 10_000);
  }

  append(input: AuditEventInput): AuditEvent {
    if (!AUDIT_OUTCOMES.has(input.outcome as never)) throw new Error(`invalid audit outcome ${input.outcome}`);
    const prev = this.records.at(-1);
    const partial: AuditEvent = {
      event_id: input.event_id ?? randomUUID(),
      timestamp: input.timestamp ?? new Date(this.clock()).toISOString().replace(/\.\d{3}Z$/, 'Z'),
      actor: input.actor,
      tool: input.tool,
      action: input.action,
      target: input.target,
      base_revision: input.base_revision,
      new_revision: input.new_revision,
      diff_hash: input.diff_hash,
      content_hash: input.content_hash,
      confirmation_id: input.confirmation_id,
      capability_id: input.capability_id,
      approvals: [...input.approvals],
      outcome: input.outcome,
      error_code: input.error_code,
      correlation_id: input.correlation_id,
      token_id: input.token_id,
      origin: input.origin,
      prev_hash: prev?.record_hash ?? 'genesis',
      record_hash: '',
    };
    const recordHash = hmac(this.config.auditHmacSecret, canonical({ ...partial, record_hash: null }));
    const record: AuditEvent = { ...partial, record_hash: recordHash };
    // WORM spec §2: every mandated field is present on every event. The type
    // system enforces the shape for typed callers; this guards untyped spreads.
    for (const field of MANDATED_AUDIT_FIELDS) {
      if (record[field] === undefined) throw new Error(`audit event is missing mandated field '${field}'`);
    }
    // Durable first: a record that cannot be persisted is never acknowledged.
    if (this.persistPath !== null) {
      try {
        appendFileSync(this.persistPath, `${JSON.stringify(record)}\n`, 'utf8');
      } catch (error) {
        throw new AuditPersistenceError(error);
      }
    }
    this.records.push(record);
    if (this.records.length > this.maxMemoryRecords) {
      const excess = this.records.length - this.maxMemoryRecords;
      const leaving = this.records.slice(0, excess);
      this.records.splice(0, excess);
      this.evicted += excess;
      // Anchors that point at evicted records were verified while those
      // records were in memory; remember them so verifyAnchors() stays sound.
      const leavingHashes = new Set(leaving.map((entry) => entry.record_hash));
      for (const anchor of this.anchors) {
        if (leavingHashes.has(anchor.head)) this.evictedHeads.add(anchor.head);
      }
    }
    return record;
  }

  /** Verify chain integrity over the in-memory window; returns the first broken index or null. */
  verify(): number | null {
    let prev = 'genesis';
    for (let index = 0; index < this.records.length; index += 1) {
      const record = this.records[index]!;
      // The first record of an evicted window links to a record that is no
      // longer in memory; every other link is checked.
      if ((index > 0 || this.evicted === 0) && record.prev_hash !== prev) return index;
      const expected = hmac(this.config.auditHmacSecret, canonical({ ...record, record_hash: null }));
      if (expected !== record.record_hash) return index;
      prev = record.record_hash;
    }
    return null;
  }

  /**
   * Every anchor must still point at a record of the chain: either one in the
   * current window, or one that was verified while it was in memory and has
   * since been evicted to the durable log.
   */
  verifyAnchors(): boolean {
    const hashes = new Set(this.records.map((record) => record.record_hash));
    return this.anchors.every((anchor) => hashes.has(anchor.head) || this.evictedHeads.has(anchor.head));
  }
  private readonly evictedHeads = new Set<string>();

  /** Detect truncation by comparing the current head with an anchored head. */
  verifyHead(expectedHead: string): boolean { return this.head === expectedHead; }

  /** Daily WORM anchor; also re-anchors whenever the head moved since the last anchor. */
  anchorDaily(now = this.clock()): AuditAnchor | null {
    const broken = this.verify();
    if (broken !== null) throw new Error(`audit chain broken at index ${broken}; refusing to anchor`);
    const last = this.records.at(-1);
    if (last === undefined) return null;
    if (this.anchors.at(-1)?.head === last.record_hash) return null;
    const anchor: AuditAnchor = {
      date: new Date(now).toISOString().slice(0, 10),
      head: last.record_hash,
      anchored_at: new Date(now).toISOString().replace(/\.\d{3}Z$/, 'Z'),
    };
    // M-8: the sink write happens BEFORE the anchor is recorded, so a failing
    // sink never leaves a phantom anchor that export() would later "verify".
    if (this.sink !== undefined) {
      const envelope: AnchorEnvelope = {
        schema_version: 1,
        sink: this.sink.kind,
        anchor,
        head_verified: this.verifyHead(anchor.head),
      };
      this.sink.write(envelope);
    }
    this.anchors.push(anchor);
    return anchor;
  }

  /**
   * M-5: the scheduled anchor must never throw into the event loop (a broken
   * chain or a failing sink would otherwise surface as an uncaught exception
   * from the interval callback). Errors are logged once, without secrets.
   */
  safeAnchorDaily(): void {
    try {
      this.anchorDaily();
    } catch (error) {
      console.error('[audit] scheduled anchor failed:', error instanceof Error ? error.message : String(error));
    }
  }

  /**
   * Anchor on a schedule for a long-running server. The timer is unref'd so it
   * never keeps the process alive; call the returned function to stop it.
   */
  startAnchorSchedule(intervalMs: number = 3_600_000): () => void {
    this.stopAnchorSchedule();
    this.anchorTimer = setInterval(() => { this.safeAnchorDaily(); }, intervalMs);
    this.anchorTimer.unref();
    return () => this.stopAnchorSchedule();
  }

  stopAnchorSchedule(): void {
    if (this.anchorTimer !== undefined) {
      clearInterval(this.anchorTimer);
      this.anchorTimer = undefined;
    }
  }

  /**
   * Export events + anchors only after automatic chain and anchor verification.
   * Refuses to export a broken or truncated chain (WORM spec §5); records
   * appended after the last anchor are simply un-anchored, not an error.
   */
  export(): AuditExport {
    const broken = this.verify();
    if (broken !== null) throw new Error(`audit chain broken at index ${broken}; refusing to export`);
    if (!this.verifyAnchors()) throw new Error('audit head mismatch; refusing to export');
    return {
      schema_version: 1,
      exported_at: new Date(this.clock()).toISOString().replace(/\.\d{3}Z$/, 'Z'),
      events: this.all.map((event) => ({ ...event })),
      anchors: this.anchors.map((anchor) => ({ ...anchor })),
      head: this.head,
      evicted_from_memory: this.evicted,
      persisted_to: this.persistPath,
    };
  }

  get retentionDays(): number { return this.config.auditRetentionDays; }
  get all(): readonly AuditEvent[] { return this.records; }
  /** Test-only view used by integrity-negative tests; production never mutates. */
  get mutable(): AuditEvent[] { return this.records; }
  get head(): string { return this.records.at(-1)?.record_hash ?? 'genesis'; }
  get evictedCount(): number { return this.evicted; }
}
