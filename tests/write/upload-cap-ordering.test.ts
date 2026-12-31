import { describe, expect, it } from 'vitest';
import { writeHarness } from './harness.js';
import type { ToolResponse } from '../../src/types.js';

/**
 * L-1 ordering: uploads are bounded by `uploadMaxBytes` (20 MiB default) and the
 * MIME allowlist, NOT the generic 64 KiB `maxBytesPerEdit`. The generic cap must
 * only apply to text/reason payloads (`mime === undefined`), otherwise
 * `MCP_WRITE_UPLOAD_MAX_BYTES` is dead and every upload >64 KiB is rejected.
 */

const PNG_SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex');
const HUNDRED_KIB = 100 * 1024;

function pngPayload(size: number): string {
  const bytes = Buffer.concat([PNG_SIGNATURE, Buffer.alloc(Math.max(0, size - PNG_SIGNATURE.length), 0)]);
  return bytes.toString('base64');
}

function uploadArgs(contentBase64: string): Record<string, unknown> {
  return {
    project: 'testwiki',
    filename: 'Large.png',
    content_base64: contentBase64,
    mime: 'image/png',
    description: 'A large but valid PNG payload',
    summary: 'upload cap ordering test',
    license: 'CC0-1.0',
    attribution: 'Test Author',
    author: 'Test Author',
    source_url: 'https://example.org/large.png',
  };
}

const errorCode = (result: ToolResponse): string =>
  ((result.structuredContent as Record<string, unknown>)['error'] as Record<string, unknown> | undefined)?.['code'] as string;

const errorMessage = (result: ToolResponse): string =>
  ((result.structuredContent as Record<string, unknown>)['error'] as Record<string, unknown> | undefined)?.['message'] as string;

describe('L-1 — upload byte-cap ordering', () => {
  it('allows a ~100 KiB PNG past the byte/MIME path under the default upload cap (round 1 preview)', async () => {
    const h = writeHarness(); // maxBytesPerEdit=65536, uploadMaxBytes=2 MiB
    const result = await h.invoke('upload_file', uploadArgs(pngPayload(HUNDRED_KIB)));

    // The generic 64 KiB edit cap must NOT reject this upload; round 1 reaches
    // the preview/confirmation stage instead of failing blast-radius.
    expect(errorCode(result)).toBeUndefined();
    expect((result.structuredContent as Record<string, unknown>)['resultType']).toBe('input_required');
    expect(h.transport.mutations).toHaveLength(0);
  });

  it('skips the generic edit cap for uploads even when maxBytesPerEdit is tiny', async () => {
    const h = writeHarness({ maxBytesPerEdit: 16 });
    const result = await h.invoke('upload_file', uploadArgs(pngPayload(HUNDRED_KIB)));
    expect(errorCode(result)).toBeUndefined();
    expect((result.structuredContent as Record<string, unknown>)['resultType']).toBe('input_required');
  });

  it('rejects a payload larger than uploadMaxBytes with the upload-specific cap', async () => {
    const h = writeHarness({ uploadMaxBytes: 1024 });
    const result = await h.invoke('upload_file', uploadArgs(pngPayload(HUNDRED_KIB)));

    expect(errorCode(result)).toBe('blast_radius_exceeded');
    expect(errorMessage(result)).toMatch(/upload byte cap/);
    expect(h.transport.mutations).toHaveLength(0);
  });
});
