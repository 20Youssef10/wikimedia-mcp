import path from 'node:path';
import { existsSync } from 'node:fs';
import type { Config } from '../config.js';
import { AuditStore, type AuditAnchor } from './audit.js';
import { createAnchorSink, sinkKindFromConfig } from './audit-sink.js';
import { hasGenuineSignedRecord, isWriteProfileConfigured, loadWriteConfig } from './config.js';
import { WriteRuntime } from './handlers.js';
import { HttpWriteTransport, tokenFromSecretStore } from './transport.js';

/**
 * One in-process runtime shared by every server instance/connection so the
 * MRTR single-use jti ledger and the audit hash chain survive across calls.
 */
let shared: { runtime: WriteRuntime; configured: boolean; stop: () => void } | undefined;

export type WriteRuntimeHandle = {
  runtime: WriteRuntime;
  /** Resolved per call so a `file:` token store can be rotated without a restart (L-14). */
  token: () => string;
  /** True when the non-inert write profile is configured. */
  configured: boolean;
};

export function defaultWriteRuntime(baseConfig: Config): WriteRuntimeHandle {
  if (shared === undefined) {
    // H-7: the genuine-signature check is wired into the production boot path.
    const writeConfig = loadWriteConfig(process.env, {
      signoffPresent: (file: string) => existsSync(file),
      genuineSignedRecord: hasGenuineSignedRecord,
    });
    if (writeConfig === null) throw new Error('write runtime requested in read-only profile');
    const configured = isWriteProfileConfigured(process.env);
    const recordsDir = path.resolve(process.cwd(), 'write-security', 'records');
    const kind = sinkKindFromConfig(writeConfig.auditSink) ?? 'local-noop';
    if (kind === 's3-object-lock' || kind === 'webhook') {
      throw new Error(`MCP_WRITE_AUDIT_SINK=${kind} requires an injected transport and is not supported by the default runtime; use append-only-log`);
    }
    // WP3: external anchoring is opt-in; `memory:*` and `local-noop` keep the
    // chain in process. Anchors are re-issued whenever the head moves (M-7/M-8).
    const sink = configured
      ? createAnchorSink(kind === 'append-only-log' ? 'append-only-log' : 'local-noop', {
        filePath: path.join(recordsDir, 'anchors.ndjson'),
      })
      : undefined;
    // M-22: a durable JSONL log lets the in-memory window stay bounded.
    const audit = new AuditStore(writeConfig, undefined, sink, configured
      ? { persistPath: path.join(recordsDir, 'audit.ndjson'), maxMemoryRecords: 10_000 }
      : {});
    const stopSchedule = configured ? audit.startAnchorSchedule() : () => {};
    const anchorOnExit = (): void => { try { audit.anchorDaily(); } catch { /* best effort */ } };
    if (configured) {
      process.once('SIGTERM', anchorOnExit);
      process.once('SIGINT', anchorOnExit);
    }
    const runtime = new WriteRuntime(writeConfig, {
      transport: new HttpWriteTransport(baseConfig.userAgent),
      fetchImpl: globalThis.fetch,
      audit,
    });
    shared = { runtime, configured, stop: stopSchedule };
  }
  return {
    runtime: shared.runtime,
    configured: shared.configured,
    token: () => tokenFromSecretStore(shared!.runtime.config),
  };
}

/** Anchor the audit chain now (used by shutdown paths); null when nothing is pending. */
export function anchorWriteAuditNow(): AuditAnchor | null {
  if (shared === undefined || !shared.configured) return null;
  return shared.runtime.audit.anchorDaily();
}

/** Test-only reset for deterministic harness isolation. */
export function resetDefaultWriteRuntime(): void {
  if (shared !== undefined) shared.stop();
  shared = undefined;
}
