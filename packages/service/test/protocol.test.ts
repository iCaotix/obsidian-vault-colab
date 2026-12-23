import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { type ErrorResponse, PROTOCOL, PROTOCOL_HEADER } from '@vault-collab/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { federated, type Service, startService } from './service.ts';

// docs/design/api.md, Versions.

const services: Service[] = [];
const own = { ...PROTOCOL };

async function start(...options: Parameters<typeof startService>): Promise<Service> {
  const s = await startService(...options);
  services.push(s);
  return s;
}

afterEach(async () => {
  Object.assign(PROTOCOL, own);
  for (const s of services.splice(0)) await s.close();
});

describe('the version of the protocol', () => {
  it('is in each answer, and the service rejects a client when one of the two is too old', async () => {
    const s = await start({ people: ['anna'] });
    s.config.protocol = { version: 4, oldest: 3 };
    const get = async (path: string, version?: string, token: string | null = s.tokens.anna!) => {
      const headers: Record<string, string> = {};
      if (token) headers.authorization = `Bearer ${token}`;
      if (version) headers[PROTOCOL_HEADER] = version;
      const res = await s.app.request(path, { headers });
      expect(res.headers.get(PROTOCOL_HEADER)).toBe('4/3');
      if (res.status !== 426) return res.status;
      const { error, outdated } = (await res.json()) as ErrorResponse;
      return [error, outdated];
    };
    expect(await get('/me', '3/1')).toBe(200);
    expect(await get('/me', '9/4')).toBe(200);
    expect(await get('/me')).toEqual(['protocol_version', 'client']);
    expect(await get('/me', '2/2')).toEqual(['protocol_version', 'client']);
    expect(await get('/me', '9/5')).toEqual(['protocol_version', 'service']);
    // The version comes before the session. Thus an old plugin does not log out.
    expect(await get('/me', '2/2', null)).toEqual(['protocol_version', 'client']);
    expect(await get('/me', '3/1', null)).toBe(401);
    // Browsers and the health check send no version.
    for (const path of ['/healthz', '/admin', '/admin/main.js']) expect(await get(path), path).toBe(200);
    expect(await get(`/s/${'a'.repeat(22)}`)).toBe(410);
  });

  it('rejects a peering when one of the two services is too old', async () => {
    const [a, b] = [await start(federated('a-server')), await start(federated('b-server'))];
    const invite = await a.ok<{ url: string; code: string }>('admin', 'POST', '/admin/peers/invites');
    const accept = async (url = invite.url) =>
      (await b.call<ErrorResponse>('admin', 'POST', '/admin/peers', { url, code: invite.code })).json;

    a.config.protocol = { version: own.version + 1, oldest: own.version + 1 };
    expect((await accept()).message).toContain('426: the client has version');

    // The services use PROTOCOL for their requests to a peer. Thus this is a new version of `b`.
    a.config.protocol = b.config.protocol = { ...own };
    Object.assign(PROTOCOL, { version: own.version + 1, oldest: own.version + 1 });
    expect((await accept()).message).toContain('426: this service has version');

    // A service from before the header accepts the request. Then the answer shows that it is too old.
    const about = JSON.stringify({ name: 'old-server', public_key: a.parts.federation.identity.publicKey, version: 1 });
    const old = createServer((_, res) => res.end(about));
    await new Promise<void>((resolve) => old.listen(0, '127.0.0.1', resolve));
    const { port } = old.address() as AddressInfo;
    const answer = await accept(`http://127.0.0.1:${port}`);
    expect(answer).toMatchObject({ error: 'peer_protocol' });
    expect(answer.message).toContain('is too old for this service');
    await new Promise((resolve) => old.close(resolve));

    expect(await b.ok('admin', 'GET', '/admin/peers')).toEqual([]);
  });
});
