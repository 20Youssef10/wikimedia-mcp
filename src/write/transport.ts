import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import type { ResolveResult } from '../types.js';
import type { MutateResult, PreviewResult, WriteTransport } from './handlers.js';
import type { WriteConfig } from './config.js';

/** Decoded upload bytes plus the sniffed MIME type (M-11). */
export type UploadPayload = { bytes: Buffer; mime: string };

/** Upper bound on each outbound write-transport request. */
export const WRITE_TRANSPORT_TIMEOUT_MS = 15_000;

/**
 * Real Action API transport used by the enabled deployment. Every mutating
 * request carries the server-side bearer token over TLS, the CSRF token obtained
 * during preview, and aborts on the shared signal. Preview fetches the current
 * revision/content/protection data; it never mutates.
 */
export class HttpWriteTransport implements WriteTransport {
  constructor(
    private readonly userAgent: string,
    private readonly fetchImpl: typeof globalThis.fetch = globalThis.fetch,
    private readonly timeoutMs: number = WRITE_TRANSPORT_TIMEOUT_MS,
  ) {}

  private deadline(signal?: AbortSignal): AbortSignal {
    return signal === undefined ? AbortSignal.timeout(this.timeoutMs) : AbortSignal.any([signal, AbortSignal.timeout(this.timeoutMs)]);
  }

  private async get(
    target: ResolveResult,
    params: Record<string, string>,
    bearerToken: string,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const query = new URLSearchParams({ action: 'query', format: 'json', ...params });
    // L-2: the preview and CSRF-token fetch carry the same bearer as mutate(),
    // otherwise MediaWiki can issue an anonymous CSRF token that mismatches the
    // authenticated mutation session (`badtoken`).
    const headers: Record<string, string> = { 'User-Agent': this.userAgent, Accept: 'application/json' };
    if (bearerToken.length > 0) headers['Authorization'] = `Bearer ${bearerToken}`;
    const response = await this.fetchImpl(`${target.actionUrl}?${query.toString()}`, {
      method: 'GET',
      headers,
      signal: this.deadline(signal),
    });
    if (!response.ok) throw new Error(`preview failed with status ${response.status}`);
    return response.json();
  }

  async preview(target: ResolveResult, title: string, bearerToken: string, signal?: AbortSignal): Promise<PreviewResult> {
    const [pageJson, tokenJson] = await Promise.all([
      this.get(target, {
        prop: 'revisions|protection', titles: title, rvprop: 'ids|content|timestamp',
        rvslots: 'main', rvlimit: '1',
      }, bearerToken, signal),
      this.get(target, { meta: 'tokens', type: 'csrf' }, bearerToken, signal),
    ]);
    const pageRecord = pageJson as { query?: { pages?: Record<string, unknown> } };
    const page = Object.values(pageRecord.query?.pages ?? {})[0] as Record<string, unknown> | undefined;
    const revisions = Array.isArray(page?.['revisions']) ? page!['revisions'] as Array<Record<string, unknown>> : [];
    const firstRevision = revisions[0];
    const slots = firstRevision && typeof firstRevision['slots'] === 'object'
      ? firstRevision['slots'] as Record<string, unknown> : {};
    const main = typeof slots['main'] === 'object' ? slots['main'] as Record<string, unknown> : {};
    const tokenRecord = tokenJson as { query?: { tokens?: Record<string, string> } };
    const protection = Array.isArray(page?.['protection']) ? page!['protection'] as Array<Record<string, unknown>> : [];
    const currentText = typeof main['*'] === 'string' ? main['*'] as string : null;
    return {
      revision: typeof firstRevision?.['revid'] === 'number' ? firstRevision['revid'] as number : null,
      baseTimestamp: typeof firstRevision?.['timestamp'] === 'string' ? firstRevision['timestamp'] as string : null,
      // M-4: the namespace MediaWiki reports for this page, never a guess.
      namespace: typeof page?.['ns'] === 'number' ? page['ns'] as number : null,
      exists: page !== undefined && !('missing' in page),
      contentHash: currentText === null ? null : `sha256:${createHash('sha256').update(currentText).digest('hex')}`,
      currentText,
      csrfToken: tokenRecord.query?.tokens?.csrftoken ?? '',
      protections: protection.map((entry) => ({
        type: String(entry['type'] ?? ''), level: String(entry['level'] ?? ''), expiry: String(entry['expiry'] ?? ''),
      })),
      protected: protection.length > 0,
    };
  }

  async mutate(
    target: ResolveResult,
    action: 'edit' | 'protect' | 'move' | 'delete' | 'upload',
    params: Record<string, string>,
    bearerToken: string,
    signal?: AbortSignal,
    file?: UploadPayload,
  ): Promise<MutateResult> {
    const headers: Record<string, string> = { 'User-Agent': this.userAgent, Authorization: `Bearer ${bearerToken}` };
    let body: FormData | string;
    if (action === 'upload') {
      // Uploads must be multipart: the file is sent as decoded bytes (M-11),
      // never as base64 text in a urlencoded field.
      if (file === undefined) throw new Error('upload requires decoded file bytes');
      const form = new FormData();
      for (const [key, value] of Object.entries(params)) form.set(key, value);
      form.set('action', action);
      form.set('format', 'json');
      const underlying = file.bytes.buffer.slice(file.bytes.byteOffset, file.bytes.byteOffset + file.bytes.byteLength) as ArrayBuffer;
      const view = new Uint8Array(underlying);
      form.set('file', new Blob([view], { type: file.mime }), params['filename'] ?? 'file');
      body = form;
    } else {
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
      body = new URLSearchParams({ action, format: 'json', ...params }).toString();
    }
    const response = await this.fetchImpl(target.actionUrl, {
      method: 'POST', headers, body, signal: this.deadline(signal),
    });
    const text = await response.text();
    if (response.status === 429) {
      const retryAfter = Number(response.headers.get('retry-after'));
      return { ok: false, newRevision: null, logId: null, status: 429, retryAfterMs: Number.isFinite(retryAfter) ? retryAfter * 1000 : null, apiErrorCode: null };
    }
    let decoded: unknown = null;
    try { decoded = JSON.parse(text); } catch { decoded = null; }
    const root = decoded as {
      error?: { code?: unknown; info?: unknown };
      edit?: { result?: unknown; newrevid?: unknown };
      delete?: { logid?: unknown };
      upload?: { result?: unknown };
      move?: unknown; protect?: unknown;
    } | null;
    const apiCode = (): string | null => (typeof root?.error?.code === 'string' ? root.error.code : null);
    if (!response.ok) {
      return { ok: false, newRevision: null, logId: null, status: response.status, retryAfterMs: null, apiErrorCode: apiCode() };
    }
    // H-6: the Action API answers HTTP 200 with an `error` object (or a
    // non-Success `result`) for most rejections; status alone is not success.
    if (root !== null && typeof root === 'object' && root.error !== undefined) {
      return { ok: false, newRevision: null, logId: null, status: response.status, retryAfterMs: null, apiErrorCode: apiCode() ?? 'unknown' };
    }
    if (action === 'edit') {
      const result = root?.edit?.result;
      if (result !== 'Success' && result !== 'nochange') {
        return { ok: false, newRevision: null, logId: null, status: response.status, retryAfterMs: null, apiErrorCode: typeof result === 'string' ? result : 'unexpected-response' };
      }
      if (result === 'nochange') {
        return { ok: true, newRevision: null, logId: null, status: response.status, retryAfterMs: null, apiErrorCode: null, noChange: true };
      }
    } else if (action === 'upload') {
      const result = root?.upload?.result;
      if (result !== 'Success') {
        return { ok: false, newRevision: null, logId: null, status: response.status, retryAfterMs: null, apiErrorCode: typeof result === 'string' ? result : 'unexpected-response' };
      }
    } else if (action === 'delete') {
      if (root?.delete === undefined) {
        return { ok: false, newRevision: null, logId: null, status: response.status, retryAfterMs: null, apiErrorCode: 'unexpected-response' };
      }
    } else if (action === 'move' || action === 'protect') {
      if (root?.[action] === undefined) {
        return { ok: false, newRevision: null, logId: null, status: response.status, retryAfterMs: null, apiErrorCode: 'unexpected-response' };
      }
    }
    return {
      ok: true,
      newRevision: typeof root?.edit?.newrevid === 'number' ? root.edit.newrevid : null,
      logId: typeof root?.delete?.logid === 'number' ? root.delete.logid : null,
      status: response.status,
      retryAfterMs: null,
      apiErrorCode: null,
    };
  }
}

/**
 * Token is selected server-side from the configured secret-store reference. A
 * `file:/path` store is re-read on every call so an operator can rotate the
 * credential without restarting the server (L-14).
 */
export function tokenFromSecretStore(config: WriteConfig, env: NodeJS.ProcessEnv = process.env): string {
  if (config.tokenStore.length === 0) return '';
  if (config.tokenStore.startsWith('file:')) {
    try {
      return readFileSync(config.tokenStore.slice('file:'.length), 'utf8').trim();
    } catch {
      return '';
    }
  }
  return env[config.tokenStore] ?? env['MCP_WRITE_TOKEN'] ?? '';
}
