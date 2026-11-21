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
    if (this.buckets.size > 10_000) this.forgetFull();
    if (b.tokens >= 1) {
      b.tokens -= 1;
      return 0;
    }
    return Math.max(1, Math.ceil((1 - b.tokens) / perMs / 1000));
  }

  /** Drop buckets that have refilled completely: they behave like new ones. */
  private forgetFull(): void {
    const t = this.now();
    const perMs = this.perMinute / 60_000;
    for (const [key, b] of this.buckets) {
      if (b.tokens + (t - b.at) * perMs >= this.perMinute) this.buckets.delete(key);
    }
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
