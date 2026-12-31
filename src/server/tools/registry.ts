import { randomUUID } from 'node:crypto';
import { McpServer, SUPPORTED_PROTOCOL_VERSIONS, type McpServerOptions, type StandardSchemaWithJSON } from '@modelcontextprotocol/server';
import type { Config } from '../../config.js';
import type { ToolResponse } from '../../types.js';
import type { WikimediaClient } from '../../upstream/client.js';
import { SERVER_INSTRUCTIONS } from '../instructions.js';
import { DISCOVERY } from '../discover.js';
import { assertNoCacheFields, cacheHints } from '../../protocol/caching.js';
import { createHandlers } from './handlers.js';
import { toolAnnotations } from './annotations.js';
import { PHASE1_TOOL_NAMES, TOOL_DESCRIPTIONS, TOOL_SCHEMAS } from './schemas.js';
import { registerMinimalResources } from '../resources/index.js';
import { registerMinimalPrompts } from '../prompts/index.js';
import { GROUP_B_DESCRIPTIONS, GROUP_B_TOOL_NAMES, buildGroupBSchemas } from '../../wikidata/schemas.js';
import { GROUP_C_DESCRIPTIONS, GROUP_C_SCHEMAS, GROUP_C_TOOL_NAMES } from '../../metrics/schemas.js';
import { GROUP_F_DESCRIPTIONS, GROUP_F_SCHEMAS, GROUP_F_TOOL_NAMES } from '../../media/schemas.js';
import { GROUP_G_DESCRIPTIONS, GROUP_G_SCHEMAS, GROUP_G_TOOL_NAMES } from '../../groupg/schemas.js';
import { createGroupGHandlers } from '../../groupg/handlers.js';
import { GROUP_D_DESCRIPTIONS, GROUP_D_SCHEMAS, GROUP_D_TOOL_NAMES } from '../../groupd/schemas.js';
import { createGroupDHandlers } from '../../groupd/handlers.js';
import { WRITE_DESCRIPTIONS, WRITE_TOOL_NAMES } from '../../write/constants.js';
import { WRITE_STANDARD_SCHEMAS } from '../../write/schemas.js';
import { createWriteHandlers, type WriteInvocation, type WriteRuntime } from '../../write/handlers.js';
import { defaultWriteRuntime } from '../../write/default-runtime.js';
import { isReadOnlyProfile } from '../../write/config.js';
import { buildConfirmationInputRequired, normalizeInputResponses } from '../../write/mrtr.js';

/** Phase 3 names — all five are pure reads and idempotent (§3.6). */
const GROUP_CF_TOOL_NAMES: readonly string[] = [...GROUP_C_TOOL_NAMES, ...GROUP_F_TOOL_NAMES];

/**
 * Static, integrity-checked DEFAULT catalogue (SR-12): 23 read-only tools plus
 * the five gated write tools, enabled by explicit Product Owner risk
 * acceptance on 2026-11-21 (write-security/signoff.md). Every write control
 * remains active; no write is auto-confirmed.
 */
export const TOOL_NAMES: readonly string[] = [
  ...PHASE1_TOOL_NAMES,
  ...GROUP_B_TOOL_NAMES,
  ...GROUP_CF_TOOL_NAMES,
  ...GROUP_G_TOOL_NAMES,
  ...GROUP_D_TOOL_NAMES,
  ...WRITE_TOOL_NAMES,
];

/** Stable identity constants re-exported for the resource document and transports. */
export { SERVER_NAME, SERVER_VERSION } from '../../protocol/result.js';
export { SUPPORTED_PROTOCOL_VERSION } from '../../protocol/meta.js';

/** A read-only deployment can still assert the 23-tool catalogue via READ_ONLY_PROFILE=1. */
export function activeToolNames(env: NodeJS.ProcessEnv = process.env): readonly string[] {
  return isReadOnlyProfile(env)
    ? TOOL_NAMES.filter((name) => !WRITE_TOOL_NAMES.includes(name as typeof WRITE_TOOL_NAMES[number]))
    : TOOL_NAMES;
}

/** Approvals travel in the request `_meta` extension namespace, never in tool arguments. */
export const APPROVALS_META_KEY = 'io.wikimedia-mcp/approvals';

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/**
 * Translate SDK MRTR/HTTP context into the server-side write invocation.
 *
 * The SDK lifts its four reserved `_meta` keys into `ctx.mcpReq.envelope` and
 * leaves extension keys (ours included) in `ctx.mcpReq._meta`; both are read so
 * the approvals are found whichever SDK shape is in use.
 */
export function writeInvocation(
  raw: Record<string, unknown>,
  ctx: unknown,
  token: string,
  signal: AbortSignal | undefined,
): WriteInvocation {
  const record = asRecord(ctx);
  const mcpReq = asRecord(record['mcpReq']);
  const rawState = mcpReq['requestState'];
  let requestState: string | undefined;
  if (typeof rawState === 'function') {
    try { requestState = (rawState as () => string | undefined)(); } catch { requestState = undefined; }
  } else if (typeof rawState === 'string') requestState = rawState;
  // H-1: the SDK exposes the PARTITIONED wire map (canonical ElicitResult
  // objects, bare booleans already dropped by the SDK). The mapper also accepts
  // the internal `{ id, value }[]` harness shape. The property is omitted when
  // no usable answer is present so the handler's `?? []` default applies.
  const inputResponses = normalizeInputResponses(mcpReq['inputResponses']);
  const extensionMeta = asRecord(mcpReq['_meta']);
  const envelope = asRecord(mcpReq['envelope']);
  const rawApprovals = extensionMeta[APPROVALS_META_KEY] ?? envelope[APPROVALS_META_KEY];
  const approvals = Array.isArray(rawApprovals)
    ? rawApprovals.filter((entry): entry is string => typeof entry === 'string') : undefined;
  const http = asRecord(record['http']);
  const req = http['req'] as Request | undefined;
  const origin = typeof req?.headers?.get === 'function' ? (req.headers.get('origin') ?? 'stdio') : 'stdio';
  const id = mcpReq['id'];
  const correlationId = typeof id === 'string' || typeof id === 'number' ? String(id) : undefined;
  return {
    raw, token, origin,
    ...(requestState === undefined ? {} : { requestState }),
    ...(inputResponses.length === 0 ? {} : { inputResponses }),
    ...(approvals === undefined ? {} : { approvals }),
    ...(correlationId === undefined ? {} : { correlationId }),
    ...(signal === undefined ? {} : { signal }),
  };
}

/**
 * Extract the inbound cancellation signal from the SDK tool-handler context.
 * The SDK exposes the original HTTP request as `ctx.http.req` (and some
 * transports surface `ctx.request` directly); both are accepted (finding H2).
 */
export function signalFromContext(ctx: unknown): AbortSignal | undefined {
  if (ctx === null || typeof ctx !== 'object') return undefined;
  const record = ctx as Record<string, unknown>;
  const candidates: unknown[] = [record['signal'], record['request']];
  const http = record['http'];
  if (http !== null && typeof http === 'object') {
    const httpRecord = http as Record<string, unknown>;
    candidates.push(httpRecord['request'], httpRecord['req']);
  }
  for (const candidate of candidates) {
    if (candidate === null || typeof candidate !== 'object') continue;
    if ('aborted' in candidate && 'addEventListener' in candidate) return candidate as AbortSignal;
    if ('signal' in candidate) {
      const signal = (candidate as { signal?: unknown }).signal;
      if (signal !== null && typeof signal === 'object' && 'aborted' in signal && 'addEventListener' in signal) {
        return signal as AbortSignal;
      }
    }
  }
  return undefined;
}

/**
 * Test/hosting seam: inject a write runtime (and its bearer-token provider)
 * instead of booting the default secret-store runtime. Ignored entirely under
 * the read-only profile, which registers no write tools.
 */
export type WriteRuntimeOverride = { runtime: WriteRuntime; token: () => string };

/**
 * Outbound MRTR translation at the tool boundary (finding H-1 / non-canonical
 * `input_required`).
 *
 * The write handler's round-1 result keeps the rich operator view in
 * `structuredContent` (including its internal ARRAY `inputRequests`). The SDK
 * wire shape instead needs a top-level `inputRequests` RECORD keyed by
 * `confirm_write`. The hybrid returned here carries BOTH: the canonical MRTR
 * fields at the top level (so a spec/SDK client can render and auto-fulfil the
 * elicitation) and the original `content`/`structuredContent` (so raw JSON-RPC
 * and operator clients keep the full preview/diff/audit view). Results that are
 * not round-1 confirmations pass through unchanged.
 */
function canonicalizeWriteToolResult(out: ToolResponse): ToolResponse {
  const view = out.structuredContent;
  if (view === null || typeof view !== 'object' || Array.isArray(view)
    || view['resultType'] !== 'input_required' || typeof view['requestState'] !== 'string') {
    return out;
  }
  const canonical = buildConfirmationInputRequired(view);
  const hybrid: Record<string, unknown> = { ...canonical };
  hybrid['content'] = out.content;
  hybrid['structuredContent'] = out.structuredContent;
  if (out.isError !== undefined) hybrid['isError'] = out.isError;
  // The SDK callback type is `CallToolResult | InputRequiredResult`; the hybrid
  // intentionally serves both wire consumers at runtime. This cast is localised
  // to the protocol boundary and uses `unknown`, never `any`.
  return hybrid as unknown as ToolResponse;
}

export function buildMcpServer(
  config: Config,
  client: WikimediaClient,
  writeOverride?: WriteRuntimeOverride,
): McpServer {
  const options: McpServerOptions = {
    capabilities: { ...DISCOVERY.capabilities },
    instructions: SERVER_INSTRUCTIONS,
    supportedProtocolVersions: [...SUPPORTED_PROTOCOL_VERSIONS, ...DISCOVERY.supportedVersions],
    cacheHints,
  };

  const server = new McpServer({ name: DISCOVERY.serverInfo.name, version: DISCOVERY.serverInfo.version }, options);
  const sessionKey = randomUUID();

  // Read-only deployments register no write tools and MUST ignore an injected
  // override; otherwise use the caller's runtime (tests/hosting) or the default.
  const writeProfile: WriteRuntimeOverride | undefined = isReadOnlyProfile()
    ? undefined
    : (writeOverride ?? defaultWriteRuntime(config));
  const writeHandlers = writeProfile === undefined ? {} : createWriteHandlers(writeProfile.runtime);
  const handlers = {
    ...createHandlers(client, config),
    ...createGroupGHandlers(client, config),
    ...createGroupDHandlers(client, config),
    ...writeHandlers,
  };
  const groupSchemas = buildGroupBSchemas(config);
  const descriptions: Record<string, string> = {
    ...TOOL_DESCRIPTIONS, ...GROUP_B_DESCRIPTIONS, ...GROUP_C_DESCRIPTIONS, ...GROUP_F_DESCRIPTIONS,
    ...GROUP_G_DESCRIPTIONS, ...GROUP_D_DESCRIPTIONS,
    ...(writeProfile === undefined ? {} : WRITE_DESCRIPTIONS),
  };
  const schemas: Record<string, StandardSchemaWithJSON> = {
    ...(TOOL_SCHEMAS as unknown as Record<string, StandardSchemaWithJSON>),
    ...(groupSchemas as unknown as Record<string, StandardSchemaWithJSON>),
    ...(GROUP_C_SCHEMAS as unknown as Record<string, StandardSchemaWithJSON>),
    ...(GROUP_F_SCHEMAS as unknown as Record<string, StandardSchemaWithJSON>),
    ...(GROUP_G_SCHEMAS as unknown as Record<string, StandardSchemaWithJSON>),
    ...(GROUP_D_SCHEMAS as unknown as Record<string, StandardSchemaWithJSON>),
    ...(writeProfile === undefined ? {} : WRITE_STANDARD_SCHEMAS as unknown as Record<string, StandardSchemaWithJSON>),
  };
  for (const name of activeToolNames()) {
    const schema = schemas[name];
    const handler = handlers[name as keyof typeof handlers];
    const description = descriptions[name];
    // A catalogue entry without a schema, handler or description is a
    // programming error; fail loudly rather than silently dropping the tool.
    if (schema === undefined || handler === undefined || description === undefined) {
      throw new Error(`tool '${name}' is in the catalogue but is missing its ${schema === undefined ? 'schema' : handler === undefined ? 'handler' : 'description'}`);
    }
    const isWrite = (WRITE_TOOL_NAMES as readonly string[]).includes(name);
    const annotations = toolAnnotations(name);
    server.registerTool(
      name,
      { description, inputSchema: schema, annotations },
      async (args: unknown, ctx) => {
        const raw = args !== null && typeof args === 'object' && !Array.isArray(args)
          ? args as Record<string, unknown> : {};
        if (isWrite && writeProfile !== undefined) {
          const writeHandler = (writeHandlers as unknown as Record<string, (r: Record<string, unknown>, i: WriteInvocation) => Promise<ToolResponse>>)[name]!;
          const writeResult = await writeHandler(raw, writeInvocation(raw, ctx, writeProfile.token(), signalFromContext(ctx)));
          return canonicalizeWriteToolResult(writeResult);
        }
        // The per-connection session key feeds count-only demand telemetry (WP6).
        const result = await (handler as (input: Record<string, unknown>, signal?: AbortSignal, sessionKey?: string) => Promise<ToolResponse>)(
          raw, signalFromContext(ctx), sessionKey,
        );
        // AC-09: a tools/call result never carries SDK cache fields.
        if (!assertNoCacheFields(result.structuredContent)) {
          throw new Error(`tool '${name}' returned a cache-hint field on a tools/call result`);
        }
        return result;
      },
    );
  }

  registerMinimalResources(server);
  registerMinimalPrompts(server);

  return server;
}

/** A fresh server per request/connection — the factory used by both transports. */
export function serverFactory(config: Config, client: WikimediaClient): () => McpServer {
  return () => buildMcpServer(config, client);
}
