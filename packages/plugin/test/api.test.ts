import { describe, expect, it } from 'vitest';
import { ApiClient, type HttpRequest, type HttpResponse } from '../src/api.ts';
import { ApiError } from '../src/api-error.ts';
import { toBase64 } from '../src/base64.ts';
import { plainHttpWarning } from '../src/plain-http.ts';

const json = (status: number, body: unknown): HttpResponse => ({
  status,
  bytes: new TextEncoder().encode(JSON.stringify(body)),
});

describe('ApiClient', () => {
  it('accepts no answer of a service that is too old, and gives the side that the service names', async () => {
    let answer: HttpResponse = json(200, { head: null, files: [] });
    let sent: HttpRequest | null = null;
    const client = new ApiClient('http://x', 't', async (req) => {
      sent = req;
      return answer;
    });
    client.protocol = { version: 3, oldest: 2 };
    const outdated = () =>
      client.tree(1).then(
        () => null,
        (e: ApiError) => [e.status, e.outdated],
      );
    // A service from before the header.
    expect(await outdated()).toEqual([426, 'service']);
    expect(sent!.headers['x-vault-collab-protocol']).toBe('3/2');
    answer.headers = { 'x-vault-collab-protocol': '2/1' };
    expect(await outdated()).toBeNull();
    answer.headers = { 'x-vault-collab-protocol': '5/4' };
    expect(await outdated()).toEqual([426, 'client']);
    // The error page of a proxy tells nothing about the version of the service.
    answer = json(502, null);
    expect(await outdated()).toEqual([502, null]);
    answer = json(426, { error: 'protocol_version', outdated: 'client' });
    expect(await outdated()).toEqual([426, 'client']);
  });

  it('waits after a 429 for the time that the service gives, then tries again', async () => {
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

  it('sends a piece again when there was no answer, and continues at the position that the service gives', async () => {
    const offsets: number[] = [];
    const waits: number[] = [];
    let drop = 1;
    const sha = 'a'.repeat(40);
    const client = new ApiClient(
      'http://x',
      't',
      async (req) => {
        const offset = Number(new URL(req.url).searchParams.get('offset'));
        offsets.push(offset);
        // Half of the file is there from an earlier sync.
        if (offset === 0) return json(409, { error: 'upload_offset', received: 5 });
        if (drop-- > 0) throw new Error('network changed');
        return offset === 5 ? json(200, { received: 9 }) : json(201, { sha, size: 10 });
      },
      async (ms) => {
        waits.push(ms);
      },
    );
    await client.upload(1, sha, new Uint8Array(10), { pieceBytes: 4 });
    expect(offsets).toEqual([0, 5, 5, 9]);
    expect(waits).toEqual([1000]);
  });

  it('stops after three attempts for a piece, and when a service never accepts a piece', async () => {
    let sent = 0;
    const offline = new ApiClient(
      'http://x',
      't',
      async () => {
        sent++;
        throw new Error('offline');
      },
      async () => {},
    );
    await expect(offline.upload(1, 'a', new Uint8Array(10), { pieceBytes: 4 })).rejects.toThrow('offline');
    expect(sent).toBe(3);
    const confused = new ApiClient('http://x', 't', async () => json(409, { error: 'upload_offset', received: 4 }));
    await expect(confused.upload(1, 'a', new Uint8Array(10), { pieceBytes: 4 })).rejects.toThrow(ApiError);
  });

  it('exchanges a setup code for a session, and sends no token of its own', async () => {
    const sent: HttpRequest[] = [];
    const client = new ApiClient('https://collab.example/', null, async (req) => {
      sent.push(req);
      return json(200, { token: 'new', user: { username: 'anna' }, vault_id: 3 });
    });
    expect((await client.setup('the-code', 'Phone')).vault_id).toBe(3);
    expect(sent).toEqual([
      expect.objectContaining({
        url: 'https://collab.example/setup',
        body: JSON.stringify({ code: 'the-code', device_name: 'Phone' }),
      }),
    ]);
    expect(sent[0]!.headers).not.toHaveProperty('authorization');
  });

  it('asks for a setup link for a different device of the user, with its vault', async () => {
    const sent: HttpRequest[] = [];
    const client = new ApiClient('https://collab.example', 'mine', async (req) => {
      sent.push(req);
      return json(201, { id: 1, code: 'c', link: 'obsidian://x', vault: 'Notes' });
    });
    expect((await client.ownSetupLink(7)).vault).toBe('Notes');
    expect(sent[0]).toMatchObject({
      url: 'https://collab.example/setup-links',
      method: 'POST',
      body: JSON.stringify({ vault_id: 7 }),
      headers: expect.objectContaining({ authorization: 'Bearer mine' }),
    });
  });

  it('sends the version of the plugin when it is known', async () => {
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
    expect(headers[0]).not.toHaveProperty('x-vault-collab-version');
    expect(headers[1]!['x-vault-collab-version']).toBe('0.5.0');
  });

  it('stops after some attempts', async () => {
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
  it('gives the same result as Buffer, with the native function and without it, across the limits of the parts', () => {
    for (const size of [0, 1, 2, 3, 0x8000 - 1, 0x8000, 0x8000 + 1, 3 * 0x8000 + 2, 1024 * 1024]) {
      const bytes = new Uint8Array(size);
      for (let i = 0; i < size; i += 65536) crypto.getRandomValues(bytes.subarray(i, i + 65536));
      expect(toBase64(bytes), String(size)).toBe(Buffer.from(bytes).toString('base64'));
    }
  });

  it('encodes only the bytes of a view into a larger buffer', () => {
    const whole = new Uint8Array([1, 2, 3, 4, 5, 6]);
    expect(toBase64(whole.subarray(2, 5))).toBe(Buffer.from([3, 4, 5]).toString('base64'));
  });
});

describe('plainHttpWarning', () => {
  it('warns for plain HTTP to a different machine, also on the LAN, and gives no other warnings', () => {
    for (const url of ['http://server.lan:8080', 'http://192.168.1.50', 'HTTP://collab.example.org/']) {
      expect(plainHttpWarning(url)).toMatch(/Plain HTTP does not encrypt/);
    }
    for (const url of [
      'https://collab.example.org',
      'http://localhost:8787',
      'http://127.0.0.1:8787',
      'http://[::1]/',
      '',
      'collab',
    ]) {
      expect(plainHttpWarning(url)).toBeNull();
    }
  });
});
