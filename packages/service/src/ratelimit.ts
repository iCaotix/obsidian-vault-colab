/**
 * Token buckets, one per key (design doc: Trust boundaries, rate limits). A
 * bucket holds up to `perMinute` tokens and refills evenly over a minute, so
 * a client can burst up to the limit and then goes on at the refill rate.
 * In memory: a restart forgets every bucket, which only ever helps a client.
 */
export class RateLimiter {
  private readonly buckets = new Map<string, { tokens: number; at: number }>();
  private readonly perMinute: number;
  private readonly now: () => number;

  constructor(perMinute: number, now: () => number = Date.now) {
    this.perMinute = perMinute;
    this.now = now;
  }

  /** Takes a token for `key`. Returns 0 when allowed, else the seconds until a token is free. */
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

  /** Drop buckets nobody took from for a minute: they are full again, like new ones. The oldest come first. */
  private forgetFull(t: number): void {
    for (const [key, b] of this.buckets) {
      if (t - b.at < 60_000) return;
      this.buckets.delete(key);
    }
  }
}

/** Things of one kind under way at once: so many for a key, and so many for all of them together. */
export class Slots<K> {
  private readonly perKey: number;
  private readonly total: number;
  private readonly held = new Map<K, number>();
  private underWay = 0;

  constructor(perKey: number, total = Number.POSITIVE_INFINITY) {
    this.perKey = perKey;
    this.total = total;
  }

  /** Takes a slot and answers how to give it back, to be called once; null when none is free. */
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
  /** Commit requests per user and minute. */
  commitsPerMinute: number;
  /** Every other authenticated request, per user and minute. */
  readsPerMinute: number;
  /** /login and /register attempts per client address, and /login per username, per minute. */
  loginsPerMinute: number;
}

export const DEFAULT_RATE_LIMITS: RateLimits = { commitsPerMinute: 60, readsPerMinute: 600, loginsPerMinute: 10 };
