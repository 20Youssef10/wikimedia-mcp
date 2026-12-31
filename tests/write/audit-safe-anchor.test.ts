import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { AuditStore, type AuditEventInput } from '../../src/write/audit.js';
import type { AnchorSink } from '../../src/write/audit-sink.js';
import { testWriteConfig } from './harness.js';

const BASE: AuditEventInput = {
  actor: { issuer: 'https://issuer.example', sub_hash: 'x', tenant: 't', client_id_hash: 'y' },
  tool: 'edit_page', action: 'edit', target: { source: 'wikipedia:en', namespace: 0, title: 'Sandbox' },
  base_revision: null, new_revision: null, diff_hash: null, content_hash: null,
  confirmation_id: null, capability_id: null, approvals: [], outcome: 'executed',
  error_code: null, correlation_id: 'r', token_id: 't', origin: 'stdio',
};

const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

afterEach(() => {
  errorSpy.mockClear();
});

afterAll(() => {
  errorSpy.mockRestore();
});

describe('M-5 — AuditStore.safeAnchorDaily scheduled wrapper', () => {
  it('never throws when the sink fails, logs once, and records no phantom anchor', () => {
    const failingSink: AnchorSink = {
      kind: 'webhook',
      write: () => { throw new Error('sink unavailable'); },
    };
    const store = new AuditStore(testWriteConfig(), () => Date.parse('2026-11-21T12:00:00Z'), failingSink);
    store.append(BASE);

    // The exact callback installed by startAnchorSchedule must be throw-safe.
    expect(() => store.safeAnchorDaily()).not.toThrow();
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy.mock.calls[0]?.[0]).toBe('[audit] scheduled anchor failed:');
    expect(String(errorSpy.mock.calls[0]?.[1])).toContain('sink unavailable');
    // The sink write happens before the anchor is recorded, so a failure leaves
    // no anchor that export()/verification would treat as persisted.
    expect(store.anchors).toHaveLength(0);

    // A later scheduled tick is equally safe and does not accumulate anchors.
    expect(() => store.safeAnchorDaily()).not.toThrow();
    expect(store.anchors).toHaveLength(0);
  });

  it('still anchors normally through the safe wrapper when the sink works', () => {
    const okSink: AnchorSink = { kind: 'local-noop', write: () => {} };
    const store = new AuditStore(testWriteConfig(), () => Date.parse('2026-11-21T12:00:00Z'), okSink);
    store.append(BASE);

    expect(() => store.safeAnchorDaily()).not.toThrow();
    expect(store.anchors).toHaveLength(1);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('does not throw when the chain itself is broken', () => {
    const store = new AuditStore(testWriteConfig(), () => Date.parse('2026-11-21T12:00:00Z'));
    store.append(BASE);
    store.mutable[0]!.tool = 'delete_page'; // break the hash chain
    expect(() => store.safeAnchorDaily()).not.toThrow();
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(String(errorSpy.mock.calls[0]?.[1])).toMatch(/chain broken/);
  });
});
