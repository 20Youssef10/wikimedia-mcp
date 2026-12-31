import type { WikimediaClient } from '../upstream/client.js';
import { BoundedCache } from '../upstream/bounded-cache.js';
import { WIKIBASE_REST_BASE } from './constants.js';
import { revisionFromETag, timestampFromHeader } from './provenance.js';

/** M-22: the per-client entity caches are bounded; least-recently-used entries are evicted. */
export const WIKIBASE_CACHE_MAX_ENTRIES = 1_000;

export type WikibaseResponse = {
  status: number;
  json: unknown;
  revision: number | null;
  timestamp: string | null;
  fromCache: boolean;
};

/**
 * Thin Wikibase REST v1.6 GET layer. It adds ETag/If-None-Match caching and
 * maps revision/timestamp from response headers; all validation and mapping
 * stays in the tool handlers (§3.1).
 */
export class WikibaseClient {
  private readonly etags = new BoundedCache<string, string>({ maxEntries: WIKIBASE_CACHE_MAX_ENTRIES });
  private readonly bodies = new BoundedCache<string, { json: unknown; timestamp: string | null }>({ maxEntries: WIKIBASE_CACHE_MAX_ENTRIES });

  constructor(private readonly client: WikimediaClient) {}

  async get(
    path: string,
    options: { signal?: AbortSignal; cacheKey?: string } = {},
  ): Promise<WikibaseResponse> {
    const cacheKey = options.cacheKey;
    const knownEtag = cacheKey === undefined ? undefined : this.etags.get(cacheKey);
    const headers: Record<string, string> = knownEtag === undefined ? {} : { 'If-None-Match': knownEtag };
    const response = await this.client.getJson(`${WIKIBASE_REST_BASE}${path}`, {
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      backend: 'wikibase-rest-v1',
      headers,
    });
    const etag = response.headers['etag'] ?? response.headers['ETag'];
    const stored = cacheKey === undefined ? undefined : this.bodies.get(cacheKey);
    if (response.status === 304 && cacheKey !== undefined && stored !== undefined) {
      return {
        status: 304,
        json: stored.json,
        revision: revisionFromETag(knownEtag),
        // A 304 may omit Last-Modified; keep the timestamp learned from the 200.
        timestamp: timestampFromHeader(response.headers['last-modified'] ?? response.headers['Last-Modified']) ?? stored.timestamp,
        fromCache: true,
      };
    }
    if (response.status >= 200 && response.status < 300 && cacheKey !== undefined) {
      if (etag !== undefined) this.etags.set(cacheKey, etag);
      this.bodies.set(cacheKey, {
        json: response.json,
        timestamp: timestampFromHeader(response.headers['last-modified'] ?? response.headers['Last-Modified']),
      });
    }
    return {
      status: response.status,
      json: response.json,
      revision: revisionFromETag(etag),
      timestamp: timestampFromHeader(response.headers['last-modified'] ?? response.headers['Last-Modified']),
      fromCache: false,
    };
  }
}
