import { rename, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { MountInfo, OwnedShareInfo, SetupLinkInfo, VaultInfo } from '@vault-collab/shared';
import { describe, expect, it } from 'vitest';
import { serviceIdentity } from '../src/federation/identity.ts';
import { fetchPeer } from '../src/federation/sign.ts';
import { liveDocumentId } from '../src/security.ts';
import { b64, passwordOf, useService } from './service.ts';

// Attacks by a person on the internet, or by a user of the service
// (docs/design/security.md, On the public internet).

const s = useService({ people: ['anna', 'ben', 'cleo'] });

describe('the routes that must have a session', () => {
  const requests = () => {
    const seen = new Map<string, [string, string]>();
    for (const r of s.app.routes) {
      if (r.method !== 'ALL') seen.set(`${r.method} ${r.path}`, [r.method, r.path.replace(/:\w+/g, '1')]);
    }
    return seen;
  };

  it('are all but the login, the files of the admin page, the web pages and the federation', async () => {
    const open: string[] = [];
    for (const [name, [method, path]] of requests()) {
      if (path.startsWith('/federation/')) continue;
      const { status } = await s.call(null, method, path, method === 'GET' ? undefined : {});
      if (status !== 401) open.push(name);
    }
    expect(open.sort()).toEqual([
      'GET /admin',
      'GET /admin/',
      'GET /admin/admin.css',
      'GET /admin/main.js',
      'GET /favicon.ico',
      'GET /healthz',
      'GET /s/:id',
      'GET /s/:id/',
      'GET /s/:id/data',
      'POST /login',
      'POST /register',
      'POST /setup',
    ]);
  });

  it('are only for an admin, for all the requests of the admin page', async () => {
    const files = new Set(['/admin', '/admin/', '/admin/admin.css', '/admin/main.js']);
    for (const [name, [method, path]] of requests()) {
      if (!/^\/(admin|invites)/.test(path) || files.has(path)) continue;
      const { status } = await s.call('ben', method, path, method === 'GET' ? undefined : {});
      expect(status, name).toBe(403);
    }
  });
});

describe('the login', () => {
  it('verifies a hash for all names, thus the response time gives no data', async () => {
    await s.ok('admin', 'POST', '/admin/users', { username: 'linkonly', author_name: 'Link only' });
    // Argon2id takes some ms. An answer without it takes much less than one ms.
    const time = async (username: string) => {
      const times: number[] = [];
      for (let i = 0; i < 9; i++) {
        const started = performance.now();
        expect((await s.login(username, 'not-the-password')).status).toBe(401);
        times.push(performance.now() - started);
      }
      return times.sort((a, b) => a - b)[4]!;
    };
    expect(await time('linkonly')).toBeGreaterThan((await time('nobody')) / 3);
  });

  it('is not possible with an old setup link after the password changed or the session ended', async () => {
    const trySetup = async (code: string) =>
      (await s.call(null, 'POST', '/setup', { code, device_name: 'thief' })).status;
    const stolen = async () => {
      await s.session('cleo', passwordOf('cleo'), 'lost phone', 'lost');
      return (await s.ok<SetupLinkInfo>('lost', 'POST', '/setup-links', {})).code;
    };
    const first = await stolen();
    const sessions = await s.ok<{ id: number; device_name: string }[]>('cleo', 'GET', '/sessions');
    await s.ok('cleo', 'DELETE', `/sessions/${sessions.find((x) => x.device_name === 'lost phone')!.id}`);
    expect(await trySetup(first)).toBe(403);

    const second = await stolen();
    const password = { current: passwordOf('cleo'), new: 'another-password' };
    await s.ok('cleo', 'PATCH', '/me', { password });
    expect(await trySetup(second)).toBe(403);
  });

  it('rejects a name that breaks the lines of a commit', async () => {
    expect((await s.call('anna', 'PATCH', '/me', { author_name: 'Anna\nCo-authored-by: Ben' })).status).toBe(400);
  });
});

describe('large changes', () => {
  it('wait for each other, thus many concurrent changes do not fill the memory', async () => {
    const { mount } = await s.vaultWithRepo('cleo', 'Large');
    const content = 'A'.repeat(8 * 1024 * 1024);
    const send = (path: string, text: string) =>
      s.call('cleo', 'POST', `/mounts/${mount}/changes`, { changes: [{ op: 'create', path, content: text }] });
    const answers = await Promise.all(Array.from({ length: 6 }, (_, i) => send(`${i}.bin`, content)));
    const taken = answers.filter((a) => a.status === 200).length;
    expect(taken).toBeGreaterThanOrEqual(1);
    expect(answers.filter((a) => a.status === 429)).toHaveLength(6 - taken);
    // After that, there is space again.
    expect((await send('after.bin', content)).status).toBe(200);
  });

  it('of one user do not block the changes of a different user', async () => {
    const theirs = await s.vaultWithRepo('anna', 'Slow');
    const mine = await s.vaultWithRepo('ben', 'Quick');
    /** A change whose body does not end before `end`. It has no length, thus it counts as the largest. */
    const open = (mount: number) => {
      let end = () => {};
      const body = new ReadableStream<Uint8Array>({
        start: (c) => {
          end = () => c.close();
        },
      });
      const headers = { 'content-type': 'application/json', authorization: `Bearer ${s.tokens.anna}` };
      const init = { method: 'POST', headers, body, duplex: 'half' } as RequestInit;
      return { answer: Promise.resolve(s.app.request(`/mounts/${mount}/changes`, init)), end: () => end() };
    };
    const change = (who: string, mount: number, path: string) =>
      s.call(who, 'POST', `/mounts/${mount}/changes`, {
        changes: [{ op: 'create', path, content: 'A'.repeat(8 * 1024 * 1024) }],
      });
    const slow = open(theirs.mount);
    const second = open(theirs.mount);
    try {
      expect((await second.answer).status).toBe(429);
      expect((await change('ben', mine.mount, 'a.bin')).status).toBe(200);
    } finally {
      slow.end();
      second.end();
    }
    expect((await slow.answer).status).toBe(400);
    expect((await change('anna', theirs.mount, 'a.bin')).status).toBe(200);
  });
});

describe('the recipient of a share', () => {
  it("never gets the location of the owner's repo, for all errors there", async () => {
    const { mount, repo, remote } = await s.vaultWithRepo('anna', 'Private');
    await s.ok('anna', 'POST', `/mounts/${mount}/changes`, {
      changes: [{ op: 'create', path: 'Shared/a.md', content: b64('a') }],
    });
    await s.ok('anna', 'POST', `/mounts/${mount}/save`);
    const offer = { repo_id: repo.id, path: 'Shared', recipient: 'ben', mode: 'rw' };
    const share = await s.ok<OwnedShareInfo>('anna', 'POST', '/shares', offer);
    const vault = await s.ok<VaultInfo>('ben', 'POST', '/vaults', { name: 'Ben' });
    const into = { vault_id: vault.id, name: 'Shared' };
    const mounted = await s.ok<MountInfo>('ben', 'POST', `/shares/${share.id}/mounts`, into);

    await rename(remote, `${remote}.gone`);
    await rm(`${s.config.clonesDir}/${repo.id}.git`, { recursive: true });
    const theirs = await s.call<{ error: string }>('ben', 'GET', `/mounts/${mounted.id}/tree`);
    expect(theirs.json.error).toBe('unreachable');
    expect(JSON.stringify(theirs.json)).not.toContain(s.root);
    // The owner gets it.
    expect(JSON.stringify((await s.call('anna', 'GET', `/mounts/${mount}/tree`)).json)).toContain(remote);
  });
});

describe('a peer', () => {
  it('cannot fill the memory with an answer that does not end', async () => {
    const server = createServer((_, res) => {
      const more = () => {
        while (res.write('x'.repeat(64 * 1024)));
        res.once('drain', more);
      };
      more();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const asked = fetchPeer(serviceIdentity(s.db, s.config), { name: 'endless', url }, 'GET', '/federation/v1/users');
      await expect(asked).rejects.toMatchObject({
        code: 'peer_unreachable',
        message: expect.stringMatching(/too long/),
      });
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});

describe('the id of a live document', () => {
  it('stays the same, because the database accepts only one id for each path', () => {
    expect(liveDocumentId(Buffer.alloc(32, 1), 7, 'Notes/a.md')).toBe('Y_Uzbzfi903ixwUVA_kmCo6fWckV0ekrPprkNUCEKxk');
  });
});
