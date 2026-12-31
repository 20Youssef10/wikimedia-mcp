import pLimit from 'p-limit';

/** Injectable clock so CI can assert pacing with fake time and no real sleep. */
export type PacingClock = {
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
};

export const REAL_CLOCK: PacingClock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }),
};

/**
 * Token bucket with a fractional refill. `ratePerSecond` tokens per second,
 * `burst` maximum tokens. Consuming a token waits (via the injectable clock)
 * until one is available (contract 11 §6.2).
 */
export class TokenBucket {
  private tokens: number;
  private lastRefill: number;

  constructor(
    readonly ratePerSecond: number,
    readonly burst: number,
    private readonly clock: PacingClock = REAL_CLOCK,
  ) {
    if (ratePerSecond <= 0 || burst < 1) throw new RangeError('Invalid token bucket configuration');
    this.tokens = burst;
    this.lastRefill = clock.now();
  }

  /**
   * Milliseconds to wait before one token is available; consumes it. Each
   * caller reserves its own future slot, so concurrent callers queue at the
   * rate rather than firing together.
   */
  waitMs(): number {
    const current = this.clock.now();
    const elapsed = Math.max(0, current - this.lastRefill);
    this.tokens = Math.min(this.burst, this.tokens + (elapsed * this.ratePerSecond) / 1000);
    this.lastRefill = current;
    if (this.tokens >= 1) {
      this.tokens -= 1;
      return 0;
    }
    const delay = Math.ceil(((1 - this.tokens) / this.ratePerSecond) * 1000);
    this.tokens = 0;
    this.lastRefill = current + delay;
    return delay;
  }

  /** Wait (via the injectable clock) until one token is available, then consume it. */
  async take(): Promise<void> {
    const waitMs = this.waitMs();
    if (waitMs > 0) await this.clock.sleep(waitMs);
  }
}

const sharedLanes = new WeakMap<object, Map<string, PacedLane>>();

/**
 * M-18: one lane per (owner, name) for the life of the owner. Lanes created
 * inside a per-request handler start with a full bucket on every call, which
 * makes the token bucket rate limit a no-op; sharing the lane keeps the
 * configured rate and burst effective across requests.
 */
export function sharedPacedLane(
  owner: object,
  name: string,
  ceiling: number,
  ratePerSecond: number,
  burst: number,
  clock: PacingClock = REAL_CLOCK,
): PacedLane {
  let lanes = sharedLanes.get(owner);
  if (lanes === undefined) {
    lanes = new Map();
    sharedLanes.set(owner, lanes);
  }
  let lane = lanes.get(name);
  if (lane === undefined) {
    lane = createPacedLane(ceiling, ratePerSecond, burst, clock);
    lanes.set(name, lane);
  }
  return lane;
}

export type PacedLane = {
  readonly ceiling: number;
  readonly ratePerSecond: number;
  readonly burst: number;
  run<T>(task: () => Promise<T>): Promise<T>;
};

/**
 * One class lane: a dedicated semaphore nested inside the client's global
 * p-limit(3), combined with the class token bucket. Class M/T use ceiling
 * min(2, CONCURRENCY_LIMIT) and 1 req/s burst 2; Class I uses the global
 * ceiling with 2 req/s burst 3 (§6.2).
 */
export function createPacedLane(
  ceiling: number,
  ratePerSecond: number,
  burst: number,
  clock: PacingClock = REAL_CLOCK,
): PacedLane {
  const limit = pLimit(Math.max(1, ceiling));
  const bucket = new TokenBucket(ratePerSecond, burst, clock);
  return {
    ceiling,
    ratePerSecond,
    burst,
    async run<T>(task: () => Promise<T>): Promise<T> {
      return limit(async () => {
        await bucket.take();
        return task();
      });
    },
  };
}
