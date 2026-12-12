import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import net from 'node:net';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { promisify } from 'node:util';
import { HocuspocusProvider, HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import type { LiveResponse, TreeResponse } from '@vault-colab/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import type { Db } from '../src/db.ts';
import { sendStream } from '../src/http/transfers.ts';
import { WorkBackups } from '../src/work-backups.ts';
import { b64, until, useService } from './service.ts';

// What a client sends, or a failure behind it, must never end the process.
// Vitest fails a run with an uncaught exception or an unhandled rejection, so
// several of these tests need no more than to reach their end.

const s = useService({ serve: { live: { debounceMs: 50, maxDebounceMs: 200 }, events: {} } });
afterEach(() => vi.restoreAllMocks());

const upgradeRequest = (path: string, host = 'x') =>
  `GET ${path} HTTP/1.1\r\nHost: ${host}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n` +
  'Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n';

/** A raw connection to the service; what it answered, once it is closed. */
function connect(url = s.url) {
  const socket = net.connect(Number(new URL(url).port), '127.0.0.1');
  socket.on('error', () => {});
  let text = '';
  socket.on('data', (d) => {
    text += d.toString('latin1');
  });
  const closed = new Promise<string>((resolve) => socket.on('close', () => resolve(text)));
  return { socket, closed, answer: () => text };
}

/** The header of a client's binary WebSocket frame of `length` bytes, masked with zeros. */
function frameHeader(length: number): Buffer {
  const header = Buffer.alloc(14);
  header[0] = 0x82;
  header[1] = 0xff;
  header.writeBigUInt64BE(BigInt(length), 2);
  return header;
}

async function liveNote(name: string, text: string) {
  const { mount } = await s.vaultWithRepo('admin', name);
  await s.ok('admin', 'POST', `/mounts/${mount}/changes`, {
    changes: [{ op: 'create', path: 'a.md', content: b64(text) }],
  });
  const { id } = await s.ok<LiveResponse>('admin', 'POST', `/mounts/${mount}/live`, { path: 'a.md' });
  return { mount, id };
}

async function openNote(id: string) {
  const socket = new HocuspocusProviderWebsocket({ url: `${s.url.replace(/^http/, 'ws')}/live`, maxAttempts: 1 });
  const document = new Y.Doc();
  await new Promise<void>((resolve, reject) => {
    new HocuspocusProvider({
      websocketProvider: socket,
      name: id,
      document,
      token: s.tokens.admin!,
      onSynced: () => resolve(),
      onAuthenticationFailed: ({ reason }) => reject(new Error(reason)),
    }).attach();
  });
  return { socket, text: document.getText('content') };
}

describe('WebSocket upgrades', () => {
  it('survive clients that reset the connection before their answer', async () => {
    const targets = [upgradeRequest('/nothing'), upgradeRequest('/live', 'a b'), upgradeRequest('/events', '[')];
    await Promise.all(
      Array.from({ length: 150 }, (_, i) => {
        const { socket, closed } = connect();
        socket.on('connect', () => {
          socket.write(targets[i % targets.length]!);
          setImmediate(() => socket.resetAndDestroy());
        });
        return closed;
      }),
    );
    expect((await s.call(null, 'GET', '/healthz')).status).toBe(200);
  });

  it('cut off a client that sends much before it logs in', async () => {
    const { socket, closed, answer } = connect();
    socket.write(upgradeRequest('/live'));
    expect(await until(() => answer().startsWith('HTTP/1.1 101'))).toBe(true);
    // One message that never ends: the WebSocket layer has to hold all of it.
    socket.write(frameHeader(4 * 1024 * 1024));
    const chunk = Buffer.alloc(64 * 1024);
    for (let i = 0; i < 5; i++) socket.write(chunk);
    await closed;
  });

  it('take a large message once someone has logged in', async () => {
    const { mount, id } = await liveNote('Large', 'start\n');
    const { socket, text } = await openNote(id);
    const pasted = 'x'.repeat(600 * 1024);
    text.insert(0, pasted);
    const size = async () => {
      const { files } = await s.ok<TreeResponse>('admin', 'GET', `/mounts/${mount}/tree`);
      return files.find((f) => f.path === 'a.md')?.size;
    };
    expect(await until(async () => (await size()) === pasted.length + 6)).toBe(true);
    socket.destroy();
  });
});

describe('failures behind a connection', () => {
  it('keep a live edit when the database cannot take it', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { mount, id } = await liveNote('Full disk', 'start\n');
    const { socket, text } = await openNote(id);
    const before = await s.sha('admin', mount, 'a.md');
    const run = s.db.run.bind(s.db);
    vi.spyOn(s.db, 'run').mockImplementation((sql, ...args) => {
      if (sql.startsWith('INSERT INTO live_updates')) throw new Error('database or disk is full');
      return run(sql, ...args);
    });
    text.insert(0, 'typed\n');
    expect(await until(async () => (await s.sha('admin', mount, 'a.md')) !== before)).toBe(true);
    socket.destroy();
  });

  it('close an events connection whose login fails inside', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const ws = new WebSocket(`${s.url.replace(/^http/, 'ws')}/events`);
    await new Promise((resolve) => ws.addEventListener('open', resolve));
    const code = new Promise<number>((resolve) => ws.addEventListener('close', (e) => resolve(e.code)));
    vi.spyOn(s.db, 'get').mockImplementation(() => {
      throw new Error('database is locked');
    });
    ws.send(JSON.stringify({ token: s.tokens.admin }));
    expect(await code).toBe(1011);
  });

  it('log a backup that fails before it reaches Git', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const backups = new WorkBackups({} as Db, 1, {
      row: () => ({ id: 1, state: 'ok' }) as never,
      withClone: () => Promise.reject(new Error('no clone')),
    });
    backups.schedule(1);
    expect(await until(() => logged.mock.calls.length > 0)).toBe(true);
  });
});

describe('requests', () => {
  it('answer HEAD for a blob without leaving git running', async () => {
    const { mount } = await s.vaultWithRepo('admin', 'Blobs');
    const content = Buffer.alloc(900 * 1024, 'x');
    await s.ok('admin', 'POST', `/mounts/${mount}/changes`, {
      changes: [{ op: 'create', path: 'big.bin', content: content.toString('base64') }],
    });
    const res = await fetch(`${s.url}/mounts/${mount}/blob/${await s.sha('admin', mount, 'big.bin')}`, {
      method: 'HEAD',
      headers: { authorization: `Bearer ${s.tokens.admin}` },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-length')).toBe(String(content.length));
    expect(await until(() => !process.getActiveResourcesInfo().includes('ProcessWrap'))).toBe(true);
  });

  it('take only so many unfinished bodies from one address, and more once those are gone', async () => {
    const start = '/login HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\n';
    const held = Array.from({ length: 100 }, (_, i) => {
      const c = connect();
      // Half of them with a length, half without: they are read in different places.
      c.socket.write(`POST ${start}${i % 2 ? 'Content-Length: 5000' : 'Transfer-Encoding: chunked'}\r\n\r\n`);
      c.socket.write(i % 2 ? '{' : '1\r\n{\r\n');
      return c;
    });
    const status = async () => (await s.login('nobody', 'whatever-password')).status;
    expect(await until(async () => (await status()) === 429)).toBe(true);
    for (const { socket } of held) socket.resetAndDestroy();
    expect(await until(async () => (await status()) === 401)).toBe(true);
  });

  it('refuse an assertion that is JSON but no object, and a username longer than any name', async () => {
    const assertion = `${Buffer.from('null').toString('base64url')}.x`;
    expect((await s.call(null, 'POST', '/federation/v1/session', { assertion, device_name: 'd' })).status).toBe(401);
    expect((await s.login('x'.repeat(201), 'whatever-password')).status).toBe(400);
  });
});

describe('files on their way', () => {
  const MIB = 1024 * 1024;
  const t = useService({ serve: {}, config: { stallMs: 400 } });
  const gitSha = (data: Uint8Array) => createHash('sha1').update(`blob ${data.length}\0`).update(data).digest('hex');
  const waiting = () => readdir(join(t.root, 'uploads')).catch(() => []);
  const noGitLeft = () => until(() => !process.getActiveResourcesInfo().includes('ProcessWrap'));

  /** The head of a request as a device sends it, for a connection that does not go on as a device would. */
  const request = (method: string, path: string, length = 0) =>
    `${method} ${path} HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${t.tokens.admin}\r\nContent-Length: ${length}\r\n\r\n`;
  const open = () => connect(t.url);

  const send = async (mount: number, data: Uint8Array, offset = 0, end = data.length) => {
    const res = await fetch(`${t.url}/mounts/${mount}/blobs/${gitSha(data)}?size=${data.length}&offset=${offset}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${t.tokens.admin}` },
      body: data.slice(offset, end),
    });
    await res.arrayBuffer();
    return res.status;
  };

  async function largeFile(name: string) {
    const { mount } = await t.vaultWithRepo('admin', name);
    const data = new Uint8Array(randomBytes(20 * MIB));
    for (let offset = 0; offset < data.length; offset += 4 * MIB) await send(mount, data, offset, offset + 4 * MIB);
    const blob = gitSha(data);
    await t.ok('admin', 'POST', `/mounts/${mount}/changes`, { changes: [{ op: 'create', path: 'film.mp4', blob }] });
    return `/mounts/${mount}/blob/${blob}`;
  }

  it('leave nothing behind when uploads are cut off, and are no error of the service', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { mount } = await t.vaultWithRepo('admin', 'Cut');
    await Promise.all(
      Array.from({ length: 12 }, async (_, i) => {
        const { socket, closed } = open();
        const sha = randomBytes(20).toString('hex');
        socket.write(request('POST', `/mounts/${mount}/blobs/${sha}?size=${MIB}&offset=0`, MIB));
        socket.write(Buffer.alloc(i * 10_000));
        await new Promise((r) => setTimeout(r, i * 10));
        if (i % 2) socket.resetAndDestroy();
        else socket.end();
        await closed;
      }),
    );
    expect(await until(async () => (await waiting()).length === 0)).toBe(true);
    expect((await t.call(null, 'GET', '/healthz')).status).toBe(200);
    expect(logged).not.toHaveBeenCalled();
  });

  it('take a piece again after a device vanished in the middle of it', async () => {
    const { mount } = await t.vaultWithRepo('admin', 'Vanished');
    const data = new Uint8Array(randomBytes(5 * MIB));
    expect(await send(mount, data, 0, 4 * MIB)).toBe(200);
    // Its connection stays open, as that of a phone without a network does.
    const { socket } = open();
    const path = `/mounts/${mount}/blobs/${gitSha(data)}?size=${data.length}&offset=${4 * MIB}`;
    socket.write(request('POST', path, MIB));
    socket.write(data.subarray(4 * MIB, 4 * MIB + 1000));
    await new Promise((r) => setTimeout(r, 100));
    expect(await send(mount, data, 4 * MIB)).toBe(201);
    socket.destroy();
  });

  it('refuse more downloads than a user may have under way, and end those nobody reads', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const path = await largeFile('Unread');
    // Each request waits its turn at the repo, so the first must not end before the seventh comes.
    t.config.stallMs = 3000;
    const status = async () => {
      const res = await fetch(`${t.url}${path}?offset=0&length=10`, {
        headers: { authorization: `Bearer ${t.tokens.admin}` },
      });
      await res.arrayBuffer();
      return res.status;
    };
    const held = Array.from({ length: 12 }, (_, i) => {
      const c = open();
      c.socket.pause();
      c.socket.write(request('GET', i % 2 ? path : `${path}?offset=0&length=${4 * MIB}`));
      return c;
    });
    expect(await until(async () => (await status()) === 429)).toBe(true);
    expect(await until(async () => (await status()) === 200)).toBe(true);
    expect(await noGitLeft()).toBe(true);
    for (const { socket } of held) socket.destroy();
  });

  it('wait for git to reach a part far into a file, however long it takes', async () => {
    async function* part() {
      await new Promise((r) => setTimeout(r, 300));
      yield Buffer.from('part');
    }
    const body = sendStream(Readable.from(part(), { objectMode: false }), 50);
    expect(await new Response(body).text()).toBe('part');
  });

  it('give their place back when downloads are cut off', async () => {
    const path = await largeFile('Hung up');
    // Longer than the test: what ends a download here is the device.
    t.config.stallMs = 60_000;
    for (let i = 0; i < 30; i++) {
      const { socket, closed } = open();
      socket.write(request('GET', i % 2 ? path : `${path}?offset=${16 * MIB}&length=${4 * MIB}`));
      await new Promise((r) => setTimeout(r, i * 3));
      socket.resetAndDestroy();
      await closed;
    }
    expect(await noGitLeft()).toBe(true);
    const held = await Promise.all(
      Array.from({ length: 6 }, () =>
        fetch(`${t.url}${path}?offset=0&length=10`, { headers: { authorization: `Bearer ${t.tokens.admin}` } }),
      ),
    );
    expect(held.map((r) => r.status)).toEqual(Array(6).fill(200));
  });
});

describe('git', () => {
  it('fails its caller, not the process, when no file descriptor is left for it', async () => {
    const script = `
      import { openSync } from 'node:fs';
      const { git, gitStream } = await import(${JSON.stringify(new URL('../src/git/exec.ts', import.meta.url).href)});
      console.log('start'); // opens stdout while it still can
      try { for (;;) openSync('/dev/null'); } catch {}
      gitStream(['version']); // nobody reads this one
      const read = async () => { for await (const _ of gitStream(['version'])); };
      const failed = await Promise.allSettled([git(['version']), read()]);
      console.log(failed.map((f) => f.reason?.code).join());`;
    const { stdout } = await promisify(execFile)('sh', [
      '-c',
      'ulimit -n 64; exec "$0" --input-type=module -e "$1"',
      process.execPath,
      script,
    ]);
    expect(stdout.trim()).toBe('start\nEMFILE,EMFILE');
  });
});
