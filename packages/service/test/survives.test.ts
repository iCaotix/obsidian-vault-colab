import net from 'node:net';
import { HocuspocusProvider, HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import type { LiveResponse, TreeResponse } from '@vault-colab/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import type { Db } from '../src/db.ts';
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
function connect() {
  const socket = net.connect(Number(new URL(s.url).port), '127.0.0.1');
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
