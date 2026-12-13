/**
 * Token buckets, one for each key (design doc: Trust boundaries, rate limits).
 * A bucket contains a maximum of `perMinute` tokens and fills again
 * continuously in one minute. Thus a client can send a group of requests up to
 * the limit, and then continues at the fill rate. The buckets are in memory. A
 * restart deletes them, which is never a disadvantage for a client.
 */
export class RateLimiter {
  private readonly buckets = new Map<string, { tokens: number; at: number }>();
  private readonly perMinute: number;
  private readonly now: () => number;

  constructor(perMinute: number, now: () => number = Date.now) {
    this.perMinute = perMinute;
    this.now = now;
  }

  /** Uses a token for `key`. Returns 0 if a token is available. If not, returns the number of seconds until one is. */
  take(key: string): number {
    const perMs = this.perMinute / 60_000;
    const t = this.now();
    const b = this.buckets.get(key) ?? { tokens: this.perMinute, at: t };
    b.tokens = Math.min(this.perMinute, b.tokens + (t - b.at) * perMs);
    b.at = t;
    this.buckets.delete(key);
    this.buckets.set(key, b);
    this.forgetFull(t);
    if (b.tokens >= 1) {
      b.tokens -= 1;
      return 0;
    }
    return Math.max(1, Math.ceil((1 - b.tokens) / perMs / 1000));
  }

  /**
   * Delete the buckets that were not used for one minute. They are full again,
   * the same as new ones. The oldest buckets are first.
   */
  private forgetFull(t: number): void {
    for (const [key, b] of this.buckets) {
      if (t - b.at < 60_000) return;
      this.buckets.delete(key);
    }
  }
}

/** A limit on concurrent operations of one type: a maximum for each key, and a maximum for all the keys together. */
export class Slots<K> {
  private readonly perKey: number;
  private readonly total: number;
  private readonly held = new Map<K, number>();
  private underWay = 0;

  constructor(perKey: number, total = Number.POSITIVE_INFINITY) {
    this.perKey = perKey;
    this.total = total;
  }

  /**
   * Uses a slot and returns the function that releases it. Call that function
   * one time. Returns null when there is no free slot.
   */
  take(key: K): (() => void) | null {
    const mine = this.held.get(key) ?? 0;
    if (mine >= this.perKey || this.underWay >= this.total) return null;
    this.held.set(key, mine + 1);
    this.underWay++;
    return () => {
      this.underWay--;
      const left = this.held.get(key)! - 1;
      if (left > 0) this.held.set(key, left);
      else this.held.delete(key);
    };
  }
}

export interface RateLimits {
  /** Commit requests for each user in one minute. */
  commitsPerMinute: number;
  /** All other authenticated requests, for each user in one minute. */
  readsPerMinute: number;
  /** Attempts in one minute for /login and /register from each client address, and for /login with each username. */
  loginsPerMinute: number;
}

export const DEFAULT_RATE_LIMITS: RateLimits = { commitsPerMinute: 60, readsPerMinute: 600, loginsPerMinute: 10 };
