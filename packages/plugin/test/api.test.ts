import { describe, expect, it } from 'vitest';
import { ApiClient, ApiError, type HttpResponse, plainHttpWarning, toBase64 } from '../src/api.ts';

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

  it('trades a setup code for a session, sending no token of its own', async () => {
    const sent: { url: string; body?: string; headers: Record<string, string> }[] = [];
    const client = new ApiClient('https://colab.example/', null, async (req) => {
      sent.push(req);
      return json(200, { token: 'new', user: { username: 'anna' }, vault_id: 3 });
    });
    expect((await client.setup('the-code', 'Phone')).vault_id).toBe(3);
    expect(sent).toEqual([
      expect.objectContaining({
        url: 'https://colab.example/setup',
        body: JSON.stringify({ code: 'the-code', device_name: 'Phone' }),
      }),
    ]);
    expect(sent[0]!.headers).not.toHaveProperty('authorization');
  });

  it('asks for a setup link for another device of mine, with the vault it takes', async () => {
    const sent: { url: string; method: string; body?: string; headers: Record<string, string> }[] = [];
    const client = new ApiClient('https://colab.example', 'mine', async (req) => {
      sent.push(req);
      return json(201, { id: 1, code: 'c', link: 'obsidian://x', vault: 'Notes' });
    });
    expect((await client.ownSetupLink(7)).vault).toBe('Notes');
    expect(sent[0]).toMatchObject({
      url: 'https://colab.example/setup-links',
      method: 'POST',
      body: JSON.stringify({ vault_id: 7 }),
      headers: expect.objectContaining({ authorization: 'Bearer mine' }),
    });
  });

  it('sends the plugin version, once it is known', async () => {
    const headers: Record<string, string>[] = [];
    const client = new ApiClient('http://x', 't', async (req) => {
      headers.push(req.headers);
      return json(200, []);
    });
    await client.sessions();
    ApiClient.version = '0.5.0';
    try {
      await client.sessions();
    } finally {
      ApiClient.version = null;
    }
    expect(headers[0]).not.toHaveProperty('x-vault-colab-version');
    expect(headers[1]!['x-vault-colab-version']).toBe('0.5.0');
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

describe('toBase64', () => {
  it('matches Buffer, natively or not, across chunk borders', () => {
    for (const size of [0, 1, 2, 3, 0x8000 - 1, 0x8000, 0x8000 + 1, 3 * 0x8000 + 2, 1024 * 1024]) {
      const bytes = new Uint8Array(size);
      for (let i = 0; i < size; i += 65536) crypto.getRandomValues(bytes.subarray(i, i + 65536));
      expect(toBase64(bytes), String(size)).toBe(Buffer.from(bytes).toString('base64'));
    }
  });

  it('encodes a view into a larger buffer by its own bytes only', () => {
    const whole = new Uint8Array([1, 2, 3, 4, 5, 6]);
    expect(toBase64(whole.subarray(2, 5))).toBe(Buffer.from([3, 4, 5]).toString('base64'));
  });
});

describe('plainHttpWarning', () => {
  it('warns for plain HTTP to another machine, LAN included, and for nothing else', () => {
    for (const url of ['http://fiddler.lan:8080', 'http://192.168.1.20', 'HTTP://colab.example.org/']) {
      expect(plainHttpWarning(url)).toMatch(/^Plain HTTP/);
    }
    for (const url of [
      'https://colab.example.org',
      'http://localhost:8787',
      'http://127.0.0.1:8787',
      'http://[::1]/',
      '',
      'colab',
    ]) {
      expect(plainHttpWarning(url)).toBeNull();
    }
  });
});
