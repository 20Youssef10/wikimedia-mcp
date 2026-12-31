import { describe, expect, it } from 'vitest';
import { APPROVALS_META_KEY, writeInvocation } from '../../src/server/tools/registry.js';

/**
 * The SDK builds `ctx.mcpReq` with `_meta` = the post-lift request `_meta`
 * (progress token + extension keys) and `envelope` = only its four reserved
 * keys. Approvals are an extension key, so they arrive on `_meta`.
 */
const sdkContext = (meta: Record<string, unknown>): unknown => ({
  sessionId: 'sess-1',
  mcpReq: {
    id: 7,
    method: 'tools/call',
    _meta: meta,
    envelope: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' },
    requestState: () => undefined,
    signal: new AbortController().signal,
  },
});

describe('writeInvocation — approvals from the real SDK context shape', () => {
  it('reads approval tokens from the _meta extension namespace', () => {
    const tokens = ['approval.a.b', 'approval.c.d'];
    const invocation = writeInvocation({}, sdkContext({ [APPROVALS_META_KEY]: tokens }), 'bearer', undefined);
    expect(invocation.approvals).toEqual(tokens);
    expect(invocation.token).toBe('bearer');
  });

  it('drops non-string entries and stays undefined when no approvals are sent', () => {
    const mixed = writeInvocation({}, sdkContext({ [APPROVALS_META_KEY]: ['approval.a.b', 42, null] }), 'bearer', undefined);
    expect(mixed.approvals).toEqual(['approval.a.b']);
    const none = writeInvocation({}, sdkContext({ progressToken: 'p' }), 'bearer', undefined);
    expect(none.approvals).toBeUndefined();
  });

  it('still honours the envelope shape and never reads approvals from tool arguments', () => {
    const legacy = writeInvocation({}, {
      mcpReq: { envelope: { [APPROVALS_META_KEY]: ['approval.e.f'] }, requestState: () => undefined },
    }, 'bearer', undefined);
    expect(legacy.approvals).toEqual(['approval.e.f']);
    const fromArgs = writeInvocation({ [APPROVALS_META_KEY]: ['approval.x.y'] }, sdkContext({}), 'bearer', undefined);
    expect(fromArgs.approvals).toBeUndefined();
  });

  it('resolves requestState from a string or an accessor and survives a throwing accessor', () => {
    const direct = writeInvocation({}, { mcpReq: { requestState: '~abc' } }, 't', undefined);
    expect(direct.requestState).toBe('~abc');
    const accessor = writeInvocation({}, { mcpReq: { requestState: () => '~def' } }, 't', undefined);
    expect(accessor.requestState).toBe('~def');
    const throwing = writeInvocation({}, { mcpReq: { requestState: () => { throw new Error('gone'); } } }, 't', undefined);
    expect(throwing.requestState).toBeUndefined();
  });

  it('tolerates a null or non-object context', () => {
    expect(writeInvocation({}, null, 't', undefined)).toMatchObject({ token: 't', origin: 'stdio' });
    expect(writeInvocation({}, 'ctx', 't', undefined).token).toBe('t');
  });
});
