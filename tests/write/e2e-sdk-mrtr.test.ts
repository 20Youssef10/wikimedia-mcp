import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { Client, type Transport as ClientTransport } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { WikimediaClient } from '../../src/upstream/client.js';
import { testConfig } from '../helpers/test-env.js';
import { APPROVALS_META_KEY, buildMcpServer } from '../../src/server/tools/registry.js';
import { CONFIRMATION_ID } from '../../src/write/constants.js';
import { approvalTokensFor, forceWriteProfileEnv, writeHarness, type Harness } from './harness.js';

/**
 * End-to-end MRTR through the REAL SDK server + Client over a linked
 * InMemoryTransport. The injected write runtime uses FakeTransport + makeFetch,
 * so no real network occurs. This is the strongest proof of finding H-1: the
 * Client sends the canonical partitioned `inputResponses` map, the SDK
 * partitions it into `ctx.mcpReq.inputResponses`, and the registry mapper turns
 * the ElicitResult into the handler's affirmative answer.
 */

const EDIT_ARGS = {
  project: 'testwiki',
  title: 'MRTR SDK E2E',
  text: 'SDK MRTR round-trip body',
  summary: 'sdk mrtr e2e',
};

const PROTECT_ARGS = {
  project: 'testwiki',
  title: 'Sandbox',
  reason: 'sdk mrtr approval negative',
  protections: [{ type: 'edit', level: 'sysop', expiry: 'infinite' }],
};

type JsonRecord = Record<string, unknown>;
type InputRequiredWire = {
  resultType?: string;
  requestState?: string;
  inputRequests?: Record<string, {
    method?: string;
    params?: { message?: string; requestedSchema?: JsonRecord };
  }>;
};
type CallResultWire = {
  isError?: boolean;
  structuredContent?: JsonRecord;
};

type Active = {
  client: Client;
  server: ReturnType<typeof buildMcpServer>;
  upstream: WikimediaClient;
};

let restoreEnv: () => void;
let active: Active | undefined;

beforeAll(() => {
  restoreEnv = forceWriteProfileEnv();
});

afterEach(async () => {
  if (active !== undefined) {
    try { await active.client.close(); } catch { /* transport already closed */ }
    try { await active.server.close(); } catch { /* transport already closed */ }
    try { active.upstream.close(); } catch { /* no persistent handle */ }
    active = undefined;
  }
});

afterAll(() => {
  restoreEnv?.();
});

async function setup(): Promise<{ harness: Harness; client: Client; raw: unknown[] }> {
  const harness = writeHarness();
  const config = testConfig();
  const upstream = new WikimediaClient(config, { useDispatcher: false });
  const server = buildMcpServer(config, upstream, {
    runtime: harness.runtime,
    token: () => harness.token,
  });

  // createLinkedPair() returns [clientTransport, serverTransport].
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  // The server must be connected first: a Client connect() immediately sends
  // initialize and an unconnected server transport would queue, not answer.
  await server.connect(serverTransport);

  const client = new Client(
    { name: 'e2e-sdk-mrtr', version: '1.0.0' },
    { capabilities: { elicitation: {} } },
  );
  // The two SDK packages bundle structurally identical Transport types; the
  // cast localises the cross-package boundary (no `any`).
  await client.connect(clientTransport as unknown as ClientTransport);

  // Tap raw server->client JSON-RPC messages to assert the full hybrid wire body
  // (the Client's decoded input_required view intentionally drops operator fields).
  const raw: unknown[] = [];
  const originalOnMessage = clientTransport.onmessage;
  clientTransport.onmessage = (message, extra) => {
    raw.push(message);
    return originalOnMessage?.(message, extra);
  };

  active = { client, server, upstream };
  return { harness, client, raw };
}

function findRawInputRequired(messages: unknown[]): JsonRecord | undefined {
  for (const message of messages) {
    if (message !== null && typeof message === 'object') {
      const result = (message as JsonRecord)['result'];
      if (result !== null && typeof result === 'object' && !Array.isArray(result)
        && (result as JsonRecord)['resultType'] === 'input_required') {
        return result as JsonRecord;
      }
    }
  }
  return undefined;
}

function errorOf(result: CallResultWire): { code?: string | undefined; reason?: string | undefined } {
  const error = result.structuredContent?.['error'];
  if (error !== null && typeof error === 'object') {
    const record = error as JsonRecord;
    const details = record['details'];
    return {
      code: typeof record['code'] === 'string' ? record['code'] : undefined,
      reason: details !== null && typeof details === 'object'
        ? String((details as JsonRecord)['reason'] ?? '') || undefined
        : undefined,
    };
  }
  return {};
}

describe('E2E SDK — canonical MRTR confirmation round trip', () => {
  it('round 1 canonical request, round 2 ElicitResult executes exactly one edit', async () => {
    const { harness, client, raw } = await setup();

    const round1 = await client.request(
      { method: 'tools/call', params: { name: 'edit_page', arguments: EDIT_ARGS } },
      { allowInputRequired: true },
    ) as unknown as InputRequiredWire;

    // --- Round 1: canonical SDK input_required -----------------------------
    expect(round1.resultType).toBe('input_required');
    const requestState = round1.requestState;
    expect(typeof requestState).toBe('string');
    const confirmation = round1.inputRequests?.[CONFIRMATION_ID];
    expect(confirmation?.method).toBe('elicitation/create');
    expect(confirmation?.params?.message?.length).toBeGreaterThan(0);
    expect(confirmation?.params?.requestedSchema).toMatchObject({
      type: 'object',
      properties: { confirm: { type: 'boolean' } },
      required: ['confirm'],
    });

    // The raw wire body additionally carries the operator/rich view.
    const rawRound1 = findRawInputRequired(raw);
    expect(rawRound1).toBeDefined();
    expect(typeof rawRound1?.['approval_state_hash']).toBe('string');
    expect(typeof rawRound1?.['diff']).toBe('string');
    expect(Array.isArray(rawRound1?.['warnings'])).toBe(true);
    expect(rawRound1?.['structuredContent']).toBeTypeOf('object');
    expect((rawRound1?.['inputRequests'] as JsonRecord | undefined)?.[CONFIRMATION_ID]).toBeDefined();

    // --- Round 2: canonical ElicitResult + approval _meta -------------------
    const state = requestState as string;
    const tokens = approvalTokensFor(state, harness.config);
    const round2 = await client.request({
      method: 'tools/call',
      params: {
        name: 'edit_page',
        arguments: EDIT_ARGS,
        requestState: state,
        inputResponses: { [CONFIRMATION_ID]: { action: 'accept', content: { confirm: true } } },
        _meta: { [APPROVALS_META_KEY]: tokens },
      },
    }, { allowInputRequired: true }) as unknown as CallResultWire;

    expect(round2.isError).not.toBe(true);
    expect(round2.structuredContent?.['executed']).toBe(true);
    expect(round2.structuredContent?.['action']).toBe('edit');

    // Exactly one edit mutation with optimistic concurrency + CSRF token.
    const edits = harness.transport.mutations.filter((mutation) => mutation.action === 'edit');
    expect(edits).toHaveLength(1);
    const mutation = edits[0]!;
    expect(mutation.params['nocreate']).toBe('1');
    expect(mutation.params['basetimestamp']).toBe('2026-11-01T00:00:00Z');
    expect(mutation.params['token']).toBe('server-csrf-token');
    // L-2: preview/CSRF fetch and mutate share the same bearer.
    expect(mutation.token).toBe(harness.token);
    expect(harness.transport.previewTokens).toContain(harness.token);
    expect(new Set(harness.transport.previewTokens)).toEqual(new Set([harness.token]));

    expect(harness.audit.all.some((event) => event.outcome === 'executed')).toBe(true);
    expect(harness.audit.verify()).toBeNull();
  });

  it('declines a two-person tool with no approval tokens: approval_required, no mutation', async () => {
    const { harness, client } = await setup();

    const preview = await client.request(
      { method: 'tools/call', params: { name: 'protect_page', arguments: PROTECT_ARGS } },
      { allowInputRequired: true },
    ) as unknown as InputRequiredWire;
    const state = preview.requestState as string;
    expect(typeof state).toBe('string');

    const before = harness.transport.mutations.length;
    const denied = await client.request({
      method: 'tools/call',
      params: {
        name: 'protect_page',
        arguments: PROTECT_ARGS,
        requestState: state,
        inputResponses: { [CONFIRMATION_ID]: { action: 'accept', content: { confirm: true } } },
      },
    }, { allowInputRequired: true }) as unknown as CallResultWire;

    expect(denied.isError).toBe(true);
    const error = errorOf(denied);
    expect(error.code).toBe('approval_required');
    expect(error.reason).toBe('missing');
    expect(harness.transport.mutations.length).toBe(before);
  });
});
