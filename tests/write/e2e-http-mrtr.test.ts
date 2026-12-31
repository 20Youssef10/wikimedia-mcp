import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WikimediaClient } from '../../src/upstream/client.js';
import { testConfig } from '../helpers/test-env.js';
import { rpc, startTestHttp, type RawResult, type TestHttpServer } from '../helpers/raw-http.js';
import type { ServerFactory } from '../../src/transport/streamable-http.js';
import { APPROVALS_META_KEY, buildMcpServer } from '../../src/server/tools/registry.js';
import { CONFIRMATION_ID } from '../../src/write/constants.js';
import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  PROTOCOL_VERSION_META_KEY,
  SUPPORTED_PROTOCOL_VERSION,
} from '../../src/protocol/meta.js';
import { approvalTokensFor, forceWriteProfileEnv, writeHarness, type Harness } from './harness.js';

/**
 * End-to-end MRTR over the REAL Streamable HTTP transport + raw JSON-RPC.
 *
 * The injected runtime uses FakeTransport + makeFetch (CIMD/JWKS), so no real
 * network occurs; only the localhost test HTTP server is real. This proves the
 * full wire path for findings H-1 (inbound partitioned ElicitResult mapping)
 * and the non-canonical outbound `input_required` shape, plus L-2 bearer/CSRF
 * parity and the executed audit event.
 */

const EDIT_ARGS = {
  project: 'testwiki',
  title: 'MRTR HTTP E2E',
  text: 'HTTP MRTR round-trip body',
  summary: 'http mrtr e2e',
};

const PROTECT_ARGS = {
  project: 'testwiki',
  title: 'Sandbox',
  reason: 'http mrtr approval negative',
  protections: [{ type: 'edit', level: 'sysop', expiry: 'infinite' }],
};

/** Replicate raw-http's routing `_meta` so an `omitMeta` call stays routable. */
function routingMeta(): Record<string, unknown> {
  return {
    [PROTOCOL_VERSION_META_KEY]: SUPPORTED_PROTOCOL_VERSION,
    [CLIENT_INFO_META_KEY]: { name: 'e2e-http-mrtr', version: '1.0.0' },
    [CLIENT_CAPABILITIES_META_KEY]: {},
  };
}

function resultOf(response: RawResult): Record<string, unknown> {
  const result = response.body['result'];
  if (result === null || typeof result !== 'object' || Array.isArray(result)) {
    throw new Error(`expected JSON-RPC result, got: ${JSON.stringify(response.body).slice(0, 600)}`);
  }
  return result as Record<string, unknown>;
}

function structuredOf(result: Record<string, unknown>): Record<string, unknown> {
  const structured = result['structuredContent'];
  if (structured === null || typeof structured !== 'object' || Array.isArray(structured)) {
    throw new Error(`missing structuredContent: ${JSON.stringify(result).slice(0, 600)}`);
  }
  return structured as Record<string, unknown>;
}

describe('E2E HTTP — canonical MRTR confirmation round trip', () => {
  let restoreEnv: () => void;
  let harness: Harness;
  let server: TestHttpServer;
  let client: WikimediaClient;
  let nextId = 100;

  beforeAll(async () => {
    restoreEnv = forceWriteProfileEnv();
    harness = writeHarness();
    const config = testConfig();
    client = new WikimediaClient(config, { useDispatcher: false });
    const factory: ServerFactory = (cfg, cli) => () =>
      buildMcpServer(cfg, cli, { runtime: harness.runtime, token: () => harness.token });
    server = await startTestHttp(config, client, factory);
  });

  afterAll(async () => {
    try {
      await server?.close();
    } finally {
      client?.close();
      restoreEnv?.();
    }
  });

  it('round 1 emits a canonical input_required record while keeping the rich view', async () => {
    const response = await rpc(server.url, {
      id: nextId++, method: 'tools/call', params: { name: 'edit_page', arguments: EDIT_ARGS },
    });
    expect(response.status).toBe(200);
    const result = resultOf(response);

    expect(result['resultType']).toBe('input_required');
    expect(typeof result['requestState']).toBe('string');
    expect(typeof result['approval_state_hash']).toBe('string');
    expect(typeof result['diff']).toBe('string');
    expect(Array.isArray(result['warnings'])).toBe(true);
    expect(result['structuredContent']).toBeTypeOf('object');

    const requests = result['inputRequests'];
    expect(requests).not.toBeNull();
    expect(typeof requests).toBe('object');
    expect(Array.isArray(requests)).toBe(false);
    const record = requests as Record<string, unknown>;
    const confirmation = record[CONFIRMATION_ID] as {
      method: string;
      params: { message: string; requestedSchema: Record<string, unknown> };
    };
    expect(confirmation.method).toBe('elicitation/create');
    expect(confirmation.params.message.length).toBeGreaterThan(0);
    expect(confirmation.params.requestedSchema).toMatchObject({
      type: 'object',
      properties: { confirm: { type: 'boolean' } },
      required: ['confirm'],
    });
  });

  it('round 2 accepts the canonical ElicitResult + approval _meta and executes exactly one edit', async () => {
    // Fresh preview/state for this test (states are single-use).
    const preview = await rpc(server.url, {
      id: nextId++, method: 'tools/call', params: { name: 'edit_page', arguments: EDIT_ARGS },
    });
    const state = resultOf(preview)['requestState'] as string;
    expect(typeof state).toBe('string');
    const tokens = approvalTokensFor(state, harness.config);

    const response = await rpc(server.url, {
      id: nextId++,
      method: 'tools/call',
      params: {
        name: 'edit_page',
        arguments: EDIT_ARGS,
        requestState: state,
        // Canonical SDK wire response: bare ElicitResult in the partitioned map.
        inputResponses: { [CONFIRMATION_ID]: { action: 'accept', content: { confirm: true } } },
        // omitMeta:true means rpc() does not overwrite this _meta; merge routing.
        _meta: { ...routingMeta(), [APPROVALS_META_KEY]: tokens },
      },
    }, { omitMeta: true });

    expect(response.status).toBe(200);
    const result = resultOf(response);
    expect(result['isError']).not.toBe(true);
    const structured = structuredOf(result);
    expect(structured['executed']).toBe(true);
    expect(structured['action']).toBe('edit');

    // Exactly one edit mutation with optimistic-concurrency fields + CSRF token.
    const edits = harness.transport.mutations.filter((mutation) => mutation.action === 'edit');
    expect(edits).toHaveLength(1);
    const mutation = edits[0]!;
    expect(mutation.params['nocreate']).toBe('1');
    expect(mutation.params['basetimestamp']).toBe('2026-11-01T00:00:00Z');
    expect(mutation.params['token']).toBe('server-csrf-token');
    // L-2: the bearer used for preview/CSRF equals the mutate bearer.
    expect(mutation.token).toBe(harness.token);
    expect(harness.transport.previewTokens.length).toBeGreaterThan(0);
    expect(harness.transport.previewTokens).toContain(harness.token);
    expect(new Set(harness.transport.previewTokens)).toEqual(new Set([harness.token]));

    // The executed outcome is hash-chained into the audit log.
    expect(harness.audit.all.some((event) => event.outcome === 'executed')).toBe(true);
    expect(harness.audit.verify()).toBeNull();
  });

  it('rejects a two-person tool round 2 without approval tokens (approval_required) and adds no mutation', async () => {
    const before = harness.transport.mutations.length;

    const preview = await rpc(server.url, {
      id: nextId++, method: 'tools/call', params: { name: 'protect_page', arguments: PROTECT_ARGS },
    });
    const state = resultOf(preview)['requestState'] as string;

    const response = await rpc(server.url, {
      id: nextId++,
      method: 'tools/call',
      params: {
        name: 'protect_page',
        arguments: PROTECT_ARGS,
        requestState: state,
        inputResponses: { [CONFIRMATION_ID]: { action: 'accept', content: { confirm: true } } },
        // Routing envelope only — deliberately no approval tokens.
        _meta: routingMeta(),
      },
    }, { omitMeta: true });

    expect(response.status).toBe(200);
    const result = resultOf(response);
    expect(result['isError']).toBe(true);
    const structured = structuredOf(result);
    const error = structured['error'] as Record<string, unknown>;
    expect(error['code']).toBe('approval_required');
    expect((error['details'] as Record<string, unknown> | undefined)?.['reason']).toBe('missing');
    expect(harness.transport.mutations.length).toBe(before);
  });
});
