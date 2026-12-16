/**
 * Token buckets (docs/design/security.md, Rate limits). A client can send a
 * group of requests up to the limit, and then continues at the fill rate. A
 * restart deletes the buckets, which is never a disadvantage for a client.
 */
export class RateLimiter {
  private readonly buckets = new Map<string, { tokens: number; at: number }>();
  private readonly perMinute: number;
  private readonly now: () => number;

  constructor(perMinute: number, now: () => number = Date.now) {
    this.perMinute = perMinute;
    this.now = now;
  }

  /** Returns 0 if a token is available. If not, returns the number of seconds until one is. */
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

  /** A bucket that was not used for one minute is full again, the same as a new one. The oldest buckets are first. */
  private forgetFull(t: number): void {
    for (const [key, b] of this.buckets) {
      if (t - b.at < 60_000) return;
      this.buckets.delete(key);
    }
  }
}

/** A limit on concurrent operations: a maximum for each key, and a maximum for all the keys together. */
export class Slots<K> {
  private readonly perKey: number;
  private readonly total: number;
  private readonly held = new Map<K, number>();
  private underWay = 0;

  constructor(perKey: number, total = Number.POSITIVE_INFINITY) {
    this.perKey = perKey;
    this.total = total;
  }

  /** Returns the function that releases the slot. Call it one time. Returns null when there is no free slot. */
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
  /** For each user. */
  commitsPerMinute: number;
  /** All other authenticated requests, for each user. */
  readsPerMinute: number;
  /** For /login and /register from each client address, and for /login with each username. */
  loginsPerMinute: number;
  /** For the web pages (/s/…) from each client address. One view is two requests. */
  pageRequestsPerMinute: number;
}

export const DEFAULT_RATE_LIMITS: RateLimits = {
  commitsPerMinute: 60,
  readsPerMinute: 600,
  loginsPerMinute: 10,
  pageRequestsPerMinute: 60,
};
