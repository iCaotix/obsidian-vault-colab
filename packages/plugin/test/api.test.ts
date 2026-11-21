import { describe, expect, it } from 'vitest';
import { ApiClient, ApiError, type HttpResponse } from '../src/api.ts';

const json = (status: number, body: unknown): HttpResponse => ({
  status,
  bytes: new TextEncoder().encode(JSON.stringify(body)),
});

describe('ApiClient', () => {
  it('waits out a 429 as long as the service asks, then retries', async () => {
    const answers = [json(429, { error: 'rate_limited', retry_after: 2 }), json(429, { error: 'rate_limited' })];
    const waits: number[] = [];
    const client = new ApiClient(
      'http://x',
      't',
      async () => answers.shift() ?? json(200, { head: null, files: [] }),
      async (ms) => {
        waits.push(ms);
      },
    );
    expect(await client.tree(1)).toEqual({ head: null, files: [] });
    expect(waits).toEqual([2000, 1000]);
  });

  it('gives up after a few attempts', async () => {
    const client = new ApiClient(
      'http://x',
      't',
      async () => json(429, { error: 'rate_limited', retry_after: 1 }),
      async () => {},
    );
    await expect(client.tree(1)).rejects.toBeInstanceOf(ApiError);
  });
});
