import { describe, expect, it } from 'vitest';
import { RateLimiter } from '../src/ratelimit.ts';

describe('RateLimiter', () => {
  it('allows a burst up to the limit, then refills evenly over a minute', () => {
    let t = 0;
    const limiter = new RateLimiter(60, () => t);
    for (let i = 0; i < 60; i++) expect(limiter.take('u')).toBe(0);
    expect(limiter.take('u')).toBe(1);
    expect(limiter.take('other')).toBe(0);
    t += 1000;
    expect(limiter.take('u')).toBe(0);
    expect(limiter.take('u')).toBe(1);
    t += 60_000;
    for (let i = 0; i < 60; i++) expect(limiter.take('u')).toBe(0);
  });

  it('says how long to wait at a slow rate', () => {
    let t = 0;
    const limiter = new RateLimiter(2, () => t);
    limiter.take('u');
    limiter.take('u');
    expect(limiter.take('u')).toBe(30);
    t += 29_000;
    expect(limiter.take('u')).toBe(1);
    t += 1000;
    expect(limiter.take('u')).toBe(0);
  });

  it('forgets who took nothing for a minute, and nobody else', () => {
    let t = 0;
    const limiter = new RateLimiter(60, () => t);
    for (let i = 0; i < 100; i++) limiter.take(`socket ${i}`);
    t += 30_000;
    for (let i = 0; i < 61; i++) limiter.take('busy');
    t += 30_000;
    limiter.take('busy');
    const { buckets } = limiter as unknown as { buckets: Map<string, unknown> };
    expect([...buckets.keys()]).toEqual(['busy']);
  });
});
