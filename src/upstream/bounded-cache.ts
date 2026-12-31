/**
 * Small bounded map with optional TTL and recency-based eviction (M-22).
 *
 * `get` refreshes recency; `set` evicts the least-recently-used entry once
 * `maxEntries` is reached, after first dropping anything already expired.
 * Used for every in-process cache so a long-running server cannot grow without
 * bound on distinct upstream keys.
 */
export class BoundedCache<K, V> {
  private readonly map = new Map<K, { value: V; expiresAt: number }>();
  private readonly maxEntries: number;
  private readonly ttlMs: number | undefined;
  private evictions = 0;

  constructor(options: { maxEntries?: number; ttlMs?: number } = {}) {
    this.maxEntries = Math.max(1, options.maxEntries ?? 1_000);
    this.ttlMs = options.ttlMs;
  }

  get size(): number { return this.map.size; }
  get evictedCount(): number { return this.evictions; }

  get(key: K, now: number = Date.now()): V | undefined {
    const entry = this.map.get(key);
    if (entry === undefined) return undefined;
    if (entry.expiresAt <= now) {
      this.map.delete(key);
      return undefined;
    }
    this.map.delete(key);
    this.map.set(key, entry);
    return entry.value;
  }

  has(key: K, now: number = Date.now()): boolean {
    return this.get(key, now) !== undefined;
  }

  set(key: K, value: V, ttlMs: number = this.ttlMs ?? Number.POSITIVE_INFINITY, now: number = Date.now()): void {
    this.map.delete(key);
    this.map.set(key, { value, expiresAt: now + Math.max(0, ttlMs) });
    if (this.map.size > this.maxEntries) {
      for (const [candidate, entry] of this.map) {
        if (this.map.size <= this.maxEntries) break;
        if (entry.expiresAt <= now) {
          this.map.delete(candidate);
          this.evictions += 1;
        }
      }
      while (this.map.size > this.maxEntries) {
        const oldest = this.map.keys().next();
        if (oldest.done === true) break;
        this.map.delete(oldest.value);
        this.evictions += 1;
      }
    }
  }

  delete(key: K): boolean { return this.map.delete(key); }
  clear(): void { this.map.clear(); }
  entries(): IterableIterator<[K, V]> {
    return [...this.map.entries()].map(([key, entry]) => [key, entry.value] as [K, V]).values();
  }
}
