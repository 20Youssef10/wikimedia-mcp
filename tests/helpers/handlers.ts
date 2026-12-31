import type { ToolResponse } from '../../src/types.js';

/**
 * Any registered tool handler, addressed by name. Test files index handler
 * maps with tool-name strings; this type keeps that convenient while remaining
 * assignable from the real `createHandlers`/`createGroupGHandlers` results.
 */
export type AnyToolHandler = (
  raw: Record<string, unknown>,
  signal?: AbortSignal,
  sessionKey?: string,
) => Promise<ToolResponse>;

export type AnyToolHandlers = Readonly<Record<string, AnyToolHandler>>;
