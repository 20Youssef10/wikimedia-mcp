/**
 * Phase 3 §3.7 Step 5 / §5.4 — code-reviewed static licence URL map and the
 * stricter extmetadata HTML stripper. Both are shared by the two Group F tools
 * (AC-87: one HTML stripper, one licence map).
 */

/** Canonical deed URLs for a small, reviewed allowlist of short names. */
export const LICENSE_URL_MAP: Readonly<Record<string, string>> = Object.freeze({
  'public domain': 'https://creativecommons.org/publicdomain/mark/1.0/',
  'pd': 'https://creativecommons.org/publicdomain/mark/1.0/',
  'pdm': 'https://creativecommons.org/publicdomain/mark/1.0/',
  'public domain mark': 'https://creativecommons.org/publicdomain/mark/1.0/',
  'cc0': 'https://creativecommons.org/publicdomain/zero/1.0/',
  'cc0 1.0': 'https://creativecommons.org/publicdomain/zero/1.0/',
  'cc by-sa 4.0': 'https://creativecommons.org/licenses/by-sa/4.0/',
  'cc by-sa 3.0': 'https://creativecommons.org/licenses/by-sa/3.0/',
  'cc by 4.0': 'https://creativecommons.org/licenses/by/4.0/',
  'cc by 3.0': 'https://creativecommons.org/licenses/by/3.0/',
  'cc by-sa 2.0': 'https://creativecommons.org/licenses/by-sa/2.0/',
});

/** Look up a canonical URL by short name; never guess or default to CC BY-SA. */
export function canonicalLicenseUrl(short: string): string | null {
  const key = short.trim().toLowerCase().replace(/\s+/g, ' ');
  return LICENSE_URL_MAP[key] ?? null;
}

/**
 * Decode the HTML entities Wikimedia responses commonly carry. Named entities
 * are decoded BEFORE `&amp;` so an escaped entity such as `&amp;lt;` stays the
 * literal text `&lt;` instead of becoming `<` (L-7).
 */
export function decodeEntities(input: string): string {
  return input
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) => safeCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_m, dec: string) => safeCodePoint(Number(dec)))
    .replace(/&nbsp;/gi, ' ')
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&times;/gi, '\u00d7')
    .replace(/&mdash;/gi, '\u2014')
    .replace(/&ndash;/gi, '\u2013')
    .replace(/&hellip;/gi, '\u2026')
    .replace(/&rarr;/gi, '\u2192')
    .replace(/&larr;/gi, '\u2190')
    .replace(/&amp;/gi, '&');
}

/** Strip tags, decode named/numeric entities and collapse whitespace (D9). The one stripper every module uses. */
export function stripExtmetadata(input: string): string {
  return decodeEntities(
    // Line and block breaks become spaces so words do not run together.
    input
      .replace(/<br\s*\/?>/gi, ' ')
      .replace(/<\/(p|div|li|tr|td|th|h[1-6])\s*>/gi, ' ')
      .replace(/<[^>]*>/g, ''),
  )
    .replace(/\s+/g, ' ')
    .trim();
}

function safeCodePoint(value: number): string {
  if (!Number.isFinite(value) || value < 0 || value > 0x10FFFF) return '';
  try {
    return String.fromCodePoint(value);
  } catch {
    return '';
  }
}
