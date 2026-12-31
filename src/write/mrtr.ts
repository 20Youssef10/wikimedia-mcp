/**
 * MRTR (multi-round-trip requests) translation for the write tools.
 *
 * The 2026-07-28 wire carries confirmation as a canonical
 * `input_required` result whose `inputRequests` is a RECORD of embedded
 * requests, and the retried call returns the client's bare response objects in
 * a partitioned `inputResponses` MAP. The write handler itself speaks a small
 * internal shape (`{ id, value }[]` plus a rich operator view); this module is
 * the single, pure seam between those two representations (findings H-1 and
 * the non-canonical outbound shape).
 *
 * Nothing here performs I/O or touches the SDK; the registry wires the
 * translated values into `ctx.mcpReq` and the tool result.
 */
import { CONFIRMATION_ID } from './constants.js';

export type NormalizedInputResponse = { id: string; value: unknown };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Normalise one wire response entry into the internal `{ id, value }` value.
 *
 * The SDK's `partitionInputResponses` already drops non-plain-object entries
 * (so a bare boolean never reaches the handler over real transport) and keeps
 * canonical `ElicitResult` objects. The mapping is deliberately defensive so
 * direct callers, older peers and the internal array harness all work:
 *
 * - bare boolean entry -> that boolean;
 * - `ElicitResult` `{ action, content }`:
 *   - `accept` with a boolean `confirm`/`confirmed`/`value`/`approved` content
 *     field -> that boolean; an accepted confirmation with no explicit field
 *     maps to `true`;
 *   - `decline`/`cancel` -> `false`;
 * - `{ value: boolean }` / `{ confirm|confirmed: boolean }` -> that boolean;
 * - any other object is preserved verbatim (other response kinds).
 */
function normalizeEntry(entry: unknown): unknown {
  if (typeof entry === 'boolean') return entry;
  if (!isPlainObject(entry)) return entry;

  const action = entry['action'];
  if (action === 'accept' || action === 'decline' || action === 'cancel') {
    if (action === 'decline' || action === 'cancel') return false;
    const content = entry['content'];
    if (isPlainObject(content)) {
      for (const key of ['confirm', 'confirmed', 'value', 'approved'] as const) {
        const field = content[key];
        if (typeof field === 'boolean') return field;
      }
    }
    // An accepted confirmation without an explicit boolean is still an accept.
    return true;
  }

  if (typeof entry['value'] === 'boolean') return entry['value'];
  if (typeof entry['confirm'] === 'boolean') return entry['confirm'];
  if (typeof entry['confirmed'] === 'boolean') return entry['confirmed'];
  return entry;
}

/**
 * Translate the SDK partitioned `inputResponses` map (or the internal array
 * shape) into the handler's `{ id, value }[]`. Returns `[]` for null,
 * primitives or garbage.
 */
export function normalizeInputResponses(raw: unknown): NormalizedInputResponse[] {
  if (raw === null || raw === undefined) return [];

  // Internal / harness shape: an existing array of `{ id, value }`.
  if (Array.isArray(raw)) {
    const out: NormalizedInputResponse[] = [];
    for (const entry of raw) {
      if (!isPlainObject(entry)) continue;
      const id = entry['id'];
      if (typeof id !== 'string') continue;
      out.push({ id, value: normalizeEntry(entry['value']) });
    }
    return out;
  }

  if (typeof raw !== 'object') return [];

  // Canonical SDK partitioned map: id -> bare response entry.
  const out: NormalizedInputResponse[] = [];
  for (const [id, entry] of Object.entries(raw as Record<string, unknown>)) {
    out.push({ id, value: normalizeEntry(entry) });
  }
  return out;
}

function asString(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return '';
}

/**
 * Build the human-facing elicitation message from the handler's rich prompt
 * (`action/target/summary/diff/warnings`). Every field is coerced defensively;
 * a prompt with no usable text falls back to a generic confirmation.
 */
export function confirmationMessage(prompt: unknown): string {
  if (!isPlainObject(prompt)) return 'Confirm this write operation to proceed.';
  const action = asString(prompt['action']);
  const target = asString(prompt['target']);
  const summary = asString(prompt['summary']);
  const diff = asString(prompt['diff']);
  const warningsValue = prompt['warnings'];
  const warnings = Array.isArray(warningsValue)
    ? warningsValue.map((warning) => asString(warning)).filter((warning) => warning.length > 0)
    : [];

  const lines: string[] = [];
  const headline = [action, target].filter((part) => part.length > 0).join(' on ');
  lines.push(headline.length > 0 ? `Confirm write: ${headline}.` : 'Confirm this write operation.');
  if (summary.length > 0) lines.push(`Summary: ${summary}`);
  if (diff.length > 0) lines.push(`Diff:\n${diff}`);
  if (warnings.length > 0) lines.push(`Warnings:\n- ${warnings.join('\n- ')}`);
  lines.push('Reply with confirm=true to proceed, or decline/cancel to abort.');
  return lines.join('\n\n');
}

/**
 * Given the handler's round-1 `structuredContent` view (which carries the
 * operator/raw-JSON fields and an internal ARRAY `inputRequests`), build the
 * SDK-canonical wire object:
 *
 *   { resultType:'input_required', requestState,
 *     inputRequests: { confirm_write: { method:'elicitation/create',
 *       params:{ message, requestedSchema:{...boolean confirm...} } } },
 *     ...operator fields }
 *
 * Operator fields are copied, never invented. The caller (registry) additionally
 * keeps the original `content`/`structuredContent` so raw JSON-RPC clients and
 * operator tooling retain the full rich view.
 */
export function buildConfirmationInputRequired(view: Record<string, unknown>): Record<string, unknown> {
  const requestState = typeof view['requestState'] === 'string' ? view['requestState'] : undefined;

  let prompt: unknown;
  const requests = view['inputRequests'];
  if (Array.isArray(requests)) {
    const first = requests[0];
    if (isPlainObject(first)) prompt = first['prompt'];
  }
  const message = confirmationMessage(prompt);

  const result: Record<string, unknown> = {
    resultType: 'input_required',
    inputRequests: {
      [CONFIRMATION_ID]: {
        method: 'elicitation/create',
        params: {
          message,
          requestedSchema: {
            type: 'object',
            properties: { confirm: { type: 'boolean' } },
            required: ['confirm'],
          },
        },
      },
    },
  };
  if (requestState !== undefined) result['requestState'] = requestState;

  // Preserve the operator/audit fields the rich view already carried.
  for (const key of ['approval_state_hash', 'audit_event_id', 'preview', 'diff', 'warnings'] as const) {
    if (view[key] !== undefined) result[key] = view[key];
  }
  // Preserve the SDK server-info `_meta` (and any future meta) verbatim.
  if (view['_meta'] !== undefined) result['_meta'] = view['_meta'];

  return result;
}
