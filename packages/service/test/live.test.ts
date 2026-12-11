import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HocuspocusProvider, HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import { type ServerType, serve } from '@hono/node-server';
import type { LiveResponse, TreeResponse, UnsavedResponse } from '@vault-colab/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { bootstrapAdmin, createApp } from '../src/app.ts';
import type { Config } from '../src/config.ts';
import { Db } from '../src/db.ts';
import { git } from '../src/git/exec.ts';
import { LiveServer } from '../src/live.ts';

// The service on a real port, as main.ts runs it: Hono answers HTTP and
// Hocuspocus takes the WebSocket upgrades to /live.

let root: string;
let db: Db;
let server: ServerType;
let live: LiveServer;
let base: string;
const tokens: Record<string, string> = {};
const mounts: Record<string, number> = {};
let shareToAnna = 0;
let remote = '';
const providers: HocuspocusProvider[] = [];
let plan: Record<'marcel' | 'anna', ReturnType<typeof connect>>;
let notes: ReturnType<typeof connect>;

async function call<T>(who: string | null, method: string, path: string, body?: unknown) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (who) headers.authorization = `Bearer ${tokens[who]}`;
  const res = await fetch(`http://${base}${path}`, {
    method,
    headers,
    body: body === undefined ? null : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, json: (text ? JSON.parse(text) : null) as T };
}

async function ok<T>(who: string | null, method: string, path: string, body?: unknown): Promise<T> {
  const r = await call<T>(who, method, path, body);
  if (r.status >= 300) throw new Error(`${method} ${path} -> ${r.status} ${JSON.stringify(r.json)}`);
  return r.json;
}

async function login(username: string, password: string, as = username) {
  tokens[as] = (await ok<{ token: string }>(null, 'POST', '/login', { username, password, device_name: as })).token;
}

async function user(username: string) {
  const { token } = await ok<{ token: string }>('admin', 'POST', '/invites');
  await ok(null, 'POST', '/register', {
    invite: token,
    username,
    password: `${username}-password`,
    author_name: username,
  });
  await login(username, `${username}-password`);
}

const b64 = (s: string) => Buffer.from(s).toString('base64');
const liveId = (who: string, mount: string, path: string) =>
  ok<LiveResponse>(who, 'POST', `/mounts/${mounts[mount]}/live`, { path });

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'vault-colab-live-'));
  const config: Config = {
    port: 0,
    dataDir: root,
    dbFile: join(root, 'db.sqlite'),
    clonesDir: join(root, 'clones'),
    masterKey: Buffer.alloc(32, 7),
    publicHost: 'colab.example',
    adminPassword: 'admin-password-123',
    allowLocalRemotes: true,
    fetchIntervalMs: 0,
    workBackupMs: 0,
    autosaveHour: null,
    backupDir: join(root, 'backup'),
    backupIntervalMs: 0,
    maxFileBytes: 25 * 1024 * 1024,
    rateLimits: { loginsPerMinute: 1000 },
  };
  db = new Db(config.dbFile);
  await bootstrapAdmin(db, config);
  const { app, live: backend } = createApp(db, config);
  server = await new Promise<ServerType>((resolve) => {
    const s = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, () => resolve(s));
  });
  // Writes into the working copy 3 s after the last edit here, instead of 2, to see the pause.
  live = new LiveServer(db, backend, { debounceMs: 3000, maxDebounceMs: 20_000, retryMs: 500, pollMs: 300 });
  live.attach(server);
  base = `127.0.0.1:${(server.address() as AddressInfo).port}`;

  // Marcel owns a repo and shares Projects/Trip with Anna (can edit) and Bob
  // (read only). Eve has a vault of her own and no share.
  await login('admin', 'admin-password-123');
  for (const name of ['marcel', 'anna', 'bob', 'eve']) await user(name);
  remote = join(root, 'marcel.git');
  await git(['init', '--quiet', '--bare', '--initial-branch=main', remote]);
  const repo = await ok<{ id: number }>('marcel', 'POST', '/repos', { url: remote, auth_kind: 'none' });
  await ok('marcel', 'POST', `/repos/${repo.id}/verify`);
  for (const name of ['marcel', 'anna', 'bob', 'eve']) {
    const vault = await ok<{ id: number }>(name, 'POST', '/vaults', { name: 'Notes' });
    if (name === 'marcel') {
      const v = await ok<{ mounts: { id: number }[] }>(name, 'PUT', `/vaults/${vault.id}/root`, { repo_id: repo.id });
      mounts.marcel = v.mounts[0]!.id;
    } else {
      mounts[`${name}Vault`] = vault.id;
    }
  }
  await ok('marcel', 'POST', `/mounts/${mounts.marcel}/changes`, {
    changes: [
      { op: 'create', path: 'Projects/Trip/Packing.md', content: b64('- tent\n') },
      { op: 'create', path: 'Projects/Trip/Route.md', content: b64('north\n') },
      { op: 'create', path: 'Projects/Trip/map.canvas', content: b64('{}\n') },
      { op: 'create', path: 'Inbox.md', content: b64('private\n') },
    ],
  });
  await ok('marcel', 'POST', `/mounts/${mounts.marcel}/save`);
  for (const [name, mode] of [
    ['anna', 'rw'],
    ['bob', 'ro'],
  ] as const) {
    const share = await ok<{ id: number }>('marcel', 'POST', '/shares', {
      repo_id: repo.id,
      path: 'Projects/Trip',
      recipient: name,
      mode,
    });
    if (name === 'anna') shareToAnna = share.id;
    const mount = await ok<{ id: number }>(name, 'POST', `/shares/${share.id}/mounts`, {
      vault_id: mounts[`${name}Vault`],
      name: 'Trip',
    });
    mounts[name] = mount.id;
  }
});

afterAll(async () => {
  for (const p of providers) {
    p.destroy();
    p.configuration.websocketProvider.destroy();
  }
  live.close();
  await new Promise((resolve) => server.close(resolve));
  db.close();
  await rm(root, { recursive: true, force: true });
});

/** A Hocuspocus client as the plugin will be: the session token in the first message. */
function connect(documentId: string, who: string) {
  const websocketProvider = new HocuspocusProviderWebsocket({ url: `ws://${base}/live`, maxAttempts: 1 });
  const document = new Y.Doc();
  let failure: (reason: string) => void = () => {};
  const failed = new Promise<string>((resolve) => {
    failure = resolve;
  });
  const provider = new HocuspocusProvider({
    websocketProvider,
    name: documentId,
    document,
    token: tokens[who] ?? who,
    onAuthenticationFailed: ({ reason }) => failure(reason),
  });
  // A provider on a socket of its own making attaches itself; on a shared one it is attached.
  provider.attach();
  providers.push(provider);
  const synced = new Promise<void>((resolve) => provider.on('synced', () => resolve()));
  const leave = () => {
    provider.destroy();
    websocketProvider.destroy();
  };
  return { provider, document, text: document.getText('content'), synced, failed, leave };
}

/** The file in Marcel's repo, as the host has it. */
const inGit = async (path: string) =>
  (
    await git(['show', `main:${path}`], { cwd: remote }).catch(() => ({ stdout: Buffer.from('<missing>') }))
  ).stdout.toString();
/** The file in the service's working copy of Marcel's repo, saved or not. */
const inWork = async (path: string) => {
  const tree = await ok<TreeResponse>('marcel', 'GET', `/mounts/${mounts.marcel}/tree`);
  const file = tree.files.find((f) => f.path === path);
  if (!file) return '<missing>';
  const res = await fetch(`http://${base}/mounts/${mounts.marcel}/blob/${file.sha}`, {
    headers: { authorization: `Bearer ${tokens.marcel}` },
  });
  return res.text();
};
/** Commits that changed a file in Marcel's repo. */
const commitsOf = async (path: string) =>
  Number((await git(['rev-list', '--count', 'main', '--', path], { cwd: remote })).stdout.toString());

const until = async (check: () => boolean, ms = 2000) => {
  for (let i = 0; i < ms / 20 && !check(); i++) await new Promise((r) => setTimeout(r, 20));
  return check();
};

describe('live document ids', () => {
  it('are the same for the owner and a recipient, and differ per file', async () => {
    const owner = await liveId('marcel', 'marcel', 'Projects/Trip/Packing.md');
    const recipient = await liveId('anna', 'anna', 'Packing.md');
    expect(owner).toEqual({ id: recipient.id, mode: 'rw' });
    expect((await liveId('bob', 'bob', 'Packing.md')).mode).toBe('ro');
    expect((await liveId('anna', 'anna', 'Route.md')).id).not.toBe(owner.id);
    expect(owner.id).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it('are only issued for Markdown notes inside a mount of the caller', async () => {
    const canvas = await call<{ error: string }>('anna', 'POST', `/mounts/${mounts.anna}/live`, { path: 'map.canvas' });
    expect(canvas.status).toBe(400);
    const outside = await call('anna', 'POST', `/mounts/${mounts.anna}/live`, { path: '../Inbox.md' });
    expect(outside.status).toBe(400);
    const foreign = await call('eve', 'POST', `/mounts/${mounts.marcel}/live`, { path: 'Inbox.md' });
    expect(foreign.status).toBe(404);
  });
});

describe('live documents over the WebSocket, next to the API on one port', () => {
  it('sync between the owner and a recipient while the API answers', async () => {
    const { id } = await liveId('marcel', 'marcel', 'Projects/Trip/Packing.md');
    await liveId('anna', 'anna', 'Packing.md');
    const marcel = connect(id, 'marcel');
    const anna = connect(id, 'anna');
    await Promise.all([marcel.synced, anna.synced]);

    expect(anna.text.toString()).toBe('- tent\n');
    marcel.text.insert(0, 'Hello from Marcel\n');
    expect(await until(() => anna.text.toString() === 'Hello from Marcel\n- tent\n')).toBe(true);
    anna.text.insert(anna.text.length, 'and from Anna\n');
    expect(await until(() => marcel.text.toString() === 'Hello from Marcel\n- tent\nand from Anna\n')).toBe(true);

    expect((await fetch(`http://${base}/healthz`)).status).toBe(200);
    expect((await call('anna', 'GET', '/me')).status).toBe(200);
  });

  it('drop the writes of a read-only share, which still sees the text', async () => {
    const { id } = await liveId('marcel', 'marcel', 'Projects/Trip/Route.md');
    await liveId('bob', 'bob', 'Route.md');
    const marcel = connect(id, 'marcel');
    const bob = connect(id, 'bob');
    await Promise.all([marcel.synced, bob.synced]);
    marcel.text.insert(0, 'from Marcel\n');
    expect(await until(() => bob.text.toString() === 'from Marcel\nnorth\n')).toBe(true);
    bob.text.insert(0, 'from Bob\n');
    expect(await until(() => marcel.text.toString().includes('from Bob'), 500)).toBe(false);
  });

  it('refuse an id that was not issued to the user, or for another file', async () => {
    const packing = await liveId('marcel', 'marcel', 'Projects/Trip/Packing.md');
    expect(await connect(packing.id, 'eve').failed).toBe('forbidden');
    const inbox = await liveId('marcel', 'marcel', 'Inbox.md');
    expect(await connect(inbox.id, 'anna').failed).toBeTruthy();
    expect(await connect('made-up-document-id', 'anna').failed).toBeTruthy();
  });

  it('refuse a session that ended or expired, and a token that is no session', async () => {
    const { id } = await liveId('anna', 'anna', 'Packing.md');
    await login('anna', 'anna-password', 'annaEnded');
    await ok('annaEnded', 'POST', '/logout');
    expect(await connect(id, 'annaEnded').failed).toBeTruthy();
    await login('anna', 'anna-password', 'annaStale');
    db.run("UPDATE sessions SET expires_at = '2000-01-01T00:00:00.000Z' WHERE device_name = 'annaStale'");
    expect(await connect(id, 'annaStale').failed).toBeTruthy();
    expect(await connect(id, 'not-a-session-token').failed).toBe('unauthenticated');
  });

  it("load the note from the working copy, write both people's edits into it after a pause, and save them as one commit", async () => {
    await ok('marcel', 'POST', `/mounts/${mounts.marcel}/changes`, {
      changes: [{ op: 'create', path: 'Projects/Trip/Plan.md', content: b64('one\ntwo\nthree\n') }],
    });
    const { id } = await liveId('marcel', 'marcel', 'Projects/Trip/Plan.md');
    await liveId('anna', 'anna', 'Plan.md');
    plan = { marcel: connect(id, 'marcel'), anna: connect(id, 'anna') };
    await Promise.all([plan.marcel.synced, plan.anna.synced]);
    expect(plan.anna.text.toString()).toBe('one\ntwo\nthree\n');

    const before = await commitsOf('Projects/Trip/Plan.md');
    plan.marcel.text.delete(0, 3);
    plan.marcel.text.insert(0, 'one, with a longer edit from Marcel');
    plan.anna.text.insert(plan.anna.text.length, 'four\n');
    const expected = 'one, with a longer edit from Marcel\ntwo\nthree\nfour\n';
    expect(await until(() => plan.marcel.text.toString() === expected)).toBe(true);
    // Nothing before the pause.
    await new Promise((r) => setTimeout(r, 1000));
    expect(await inWork('Projects/Trip/Plan.md')).toBe('one\ntwo\nthree\n');

    for (let i = 0; i < 100 && (await inWork('Projects/Trip/Plan.md')) !== expected; i++) {
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(await inWork('Projects/Trip/Plan.md')).toBe(expected);
    // In the working copy only, until someone saves.
    expect(await inGit('Projects/Trip/Plan.md')).toBe('<missing>');
    expect(await commitsOf('Projects/Trip/Plan.md')).toBe(before);
    await ok('anna', 'POST', `/mounts/${mounts.anna}/save`);
    expect(await inGit('Projects/Trip/Plan.md')).toBe(expected);
    const log = (
      await git(['log', '-1', '--format=%an|%cn|%B', 'main', '--', 'Projects/Trip/Plan.md'], { cwd: remote })
    ).stdout.toString();
    // Earlier tests left other files of the folder unsaved; the save takes them too.
    expect(log).toMatch(/^marcel\|Vault Colab\|anna: saved \d+ files via Vault Colab/);
    expect(log).toContain('Co-authored-by: anna <anna@users.noreply.colab.example>');
  });

  it('bring a push from outside into the document, and keep the live edits', async () => {
    // Another Git client changes the last line while Marcel edits the second.
    const clone = join(root, 'outside');
    await git(['clone', '--quiet', remote, clone]);
    const env = {
      GIT_AUTHOR_NAME: 'Outside',
      GIT_AUTHOR_EMAIL: 'o@x',
      GIT_COMMITTER_NAME: 'Outside',
      GIT_COMMITTER_EMAIL: 'o@x',
    };
    const path = join(clone, 'Projects/Trip/Plan.md');
    const { readFile, writeFile } = await import('node:fs/promises');
    await writeFile(path, (await readFile(path, 'utf8')).replace('four\n', 'four, from outside\n'));
    await git(['commit', '--quiet', '-am', 'from outside'], { cwd: clone, env });
    await git(['push', '--quiet', 'origin', 'main'], { cwd: clone });

    const at = plan.marcel.text.toString().indexOf('two');
    plan.marcel.text.delete(at, 3);
    plan.marcel.text.insert(at, 'TWO');
    const expected = 'one, with a longer edit from Marcel\nTWO\nthree\nfour, from outside\n';
    expect(await until(() => plan.anna.text.toString() === expected, 8000)).toBe(true);
    for (let i = 0; i < 50 && (await inWork('Projects/Trip/Plan.md')) !== expected; i++) {
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(await inWork('Projects/Trip/Plan.md')).toBe(expected);
  });

  it('write into the working copy as soon as the last editor leaves', async () => {
    plan.marcel.text.insert(0, '# Plan\n');
    await until(() => plan.anna.text.toString().startsWith('# Plan\n'));
    plan.marcel.leave();
    plan.anna.leave();
    // Well before the 3 s pause.
    let committed = false;
    for (let i = 0; i < 15 && !committed; i++) {
      await new Promise((r) => setTimeout(r, 100));
      committed = (await inWork('Projects/Trip/Plan.md')).startsWith('# Plan\n');
    }
    expect(committed).toBe(true);
  });

  it('show a Sync now from a device that is not live in the open note', async () => {
    await ok('marcel', 'POST', `/mounts/${mounts.marcel}/changes`, {
      changes: [{ op: 'create', path: 'Projects/Trip/Notes.md', content: b64('a\nb\n') }],
    });
    const { id } = await liveId('anna', 'anna', 'Notes.md');
    notes = connect(id, 'anna');
    await notes.synced;
    expect(notes.text.toString()).toBe('a\nb\n');
    const tree = await ok<{ files: { path: string; sha: string }[] }>('marcel', 'GET', `/mounts/${mounts.marcel}/tree`);
    const sha = tree.files.find((f) => f.path === 'Projects/Trip/Notes.md')!.sha;
    await ok('marcel', 'POST', `/mounts/${mounts.marcel}/changes`, {
      changes: [{ op: 'update', path: 'Projects/Trip/Notes.md', sha, content: b64('a\nb\nfrom a sync\n') }],
    });
    expect(await until(() => notes.text.toString() === 'a\nb\nfrom a sync\n')).toBe(true);
  });

  it('take a revert of the note, typing that reached the working copy included, and save none of it', async () => {
    await ok('marcel', 'POST', `/mounts/${mounts.marcel}/changes`, {
      changes: [{ op: 'create', path: 'Projects/Trip/Reverted.md', content: b64('one\n') }],
    });
    await ok('marcel', 'POST', `/mounts/${mounts.marcel}/save`);
    const { id } = await liveId('anna', 'anna', 'Reverted.md');
    const note = connect(id, 'anna');
    await note.synced;
    note.text.insert(note.text.length, 'two, typed by Anna\n');
    // Written into the working copy after the pause: unsaved, with Anna as who changed it.
    for (let i = 0; i < 100 && (await inWork('Projects/Trip/Reverted.md')) === 'one\n'; i++) {
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(await inWork('Projects/Trip/Reverted.md')).toBe('one\ntwo, typed by Anna\n');

    const { reverted } = await ok<{ reverted: number }>('marcel', 'POST', `/mounts/${mounts.marcel}/revert`, {
      paths: ['Projects/Trip/Reverted.md'],
    });
    expect(reverted).toBe(1);
    expect(await until(() => note.text.toString() === 'one\n')).toBe(true);
    expect(await inWork('Projects/Trip/Reverted.md')).toBe('one\n');
    const unsaved = await ok<UnsavedResponse>('anna', 'GET', `/mounts/${mounts.anna}/unsaved`);
    expect(unsaved.files.map((f) => f.path)).not.toContain('Reverted.md');
    // Still not back after the note's next pause.
    await new Promise((r) => setTimeout(r, 3500));
    expect(await inWork('Projects/Trip/Reverted.md')).toBe('one\n');
    note.leave();
  });

  it('show a push from another Git client after the next fetch', async () => {
    await ok('marcel', 'POST', `/mounts/${mounts.marcel}/save`);
    const clone = join(root, 'outside');
    const env = {
      GIT_AUTHOR_NAME: 'Outside',
      GIT_AUTHOR_EMAIL: 'o@x',
      GIT_COMMITTER_NAME: 'Outside',
      GIT_COMMITTER_EMAIL: 'o@x',
    };
    await git(['pull', '--quiet', '--rebase', 'origin', 'main'], { cwd: clone, env });
    const { readFile, writeFile } = await import('node:fs/promises');
    const path = join(clone, 'Projects/Trip/Notes.md');
    await writeFile(path, `from outside\n${await readFile(path, 'utf8')}`);
    await git(['commit', '--quiet', '-am', 'from outside'], { cwd: clone, env });
    await git(['push', '--quiet', 'origin', 'main'], { cwd: clone });
    expect(await until(() => notes.text.toString() === 'from outside\na\nb\nfrom a sync\n', 3000)).toBe(true);
  });

  it('tell the editors of a note deleted in Git, and close it', async () => {
    const gone = new Promise<string>((resolve) =>
      notes.provider.on('stateless', ({ payload }: { payload: string }) => resolve(payload)),
    );
    const tree = await ok<{ files: { path: string; sha: string }[] }>('marcel', 'GET', `/mounts/${mounts.marcel}/tree`);
    const sha = tree.files.find((f) => f.path === 'Projects/Trip/Notes.md')!.sha;
    await ok('marcel', 'POST', `/mounts/${mounts.marcel}/changes`, {
      changes: [{ op: 'delete', path: 'Projects/Trip/Notes.md', sha }],
    });
    expect(JSON.parse(await gone)).toEqual({ event: 'gone' });
    expect(await until(() => !live.hocuspocus.documents.has(notes.provider.configuration.name))).toBe(true);
  });

  describe('act on open connections when access changes', () => {
    let repoId = 0;
    let doraShare = 0;
    let packing = '';

    /** The next stateless notice a client gets. */
    const notice = (client: ReturnType<typeof connect>) =>
      new Promise<unknown>((resolve) =>
        client.provider.on('stateless', ({ payload }: { payload: string }) => resolve(JSON.parse(payload))),
      );

    beforeAll(async () => {
      repoId = (await ok<{ repos: { id: number }[] }>('marcel', 'GET', '/me')).repos[0]!.id;
      for (const name of ['dora', 'carl']) await user(name);
      const vault = await ok<{ id: number }>('dora', 'POST', '/vaults', { name: 'Notes' });
      doraShare = (
        await ok<{ id: number }>('marcel', 'POST', '/shares', {
          repo_id: repoId,
          path: 'Projects/Trip',
          recipient: 'dora',
          mode: 'rw',
        })
      ).id;
      mounts.dora = (
        await ok<{ id: number }>('dora', 'POST', `/shares/${doraShare}/mounts`, { vault_id: vault.id, name: 'Trip' })
      ).id;
      packing = (await liveId('dora', 'dora', 'Packing.md')).id;
      await liveId('marcel', 'marcel', 'Projects/Trip/Packing.md');
    });

    it('turn a connection read-only when its share becomes read-only, and editable again', async () => {
      const marcel = connect(packing, 'marcel');
      const dora = connect(packing, 'dora');
      await Promise.all([marcel.synced, dora.synced]);
      const toRo = notice(dora);
      await ok('marcel', 'PATCH', `/shares/${doraShare}`, { mode: 'ro' });
      expect(await toRo).toEqual({ event: 'mode', mode: 'ro' });
      dora.text.insert(0, 'while read-only\n');
      expect(await until(() => marcel.text.toString().includes('while read-only'), 500)).toBe(false);
      dora.leave();

      // The plugin's editor takes no edits while read-only; a second device of Dora's made none.
      const doraPhone = connect(packing, 'dora');
      await doraPhone.synced;
      const toRw = notice(doraPhone);
      await ok('marcel', 'PATCH', `/shares/${doraShare}`, { mode: 'rw' });
      expect(await toRw).toEqual({ event: 'mode', mode: 'rw' });
      doraPhone.text.insert(0, 'editable again\n');
      expect(await until(() => marcel.text.toString().includes('editable again'))).toBe(true);
      marcel.leave();
      doraPhone.leave();
    });

    it('close a connection whose session ends', async () => {
      await login('dora', 'dora-password', 'doraPhone');
      const phone = connect(packing, 'doraPhone');
      await phone.synced;
      const revoked = notice(phone);
      const sessions = await ok<{ id: number; device_name: string }[]>('dora', 'GET', '/sessions');
      await ok('dora', 'DELETE', `/sessions/${sessions.find((x) => x.device_name === 'doraPhone')!.id}`);
      expect(await revoked).toEqual({ event: 'revoked' });
    });

    it('close a connection whose share is stopped', async () => {
      const dora = connect(packing, 'dora');
      await dora.synced;
      const revoked = notice(dora);
      await ok('marcel', 'DELETE', `/shares/${doraShare}`);
      expect(await revoked).toEqual({ event: 'revoked' });
    });

    it('close a connection of an owner who is removed', async () => {
      await ok('marcel', 'POST', `/repos/${repoId}/owners`, { username: 'carl' });
      const vault = await ok<{ id: number }>('carl', 'POST', '/vaults', { name: 'Shared repo' });
      const v = await ok<{ mounts: { id: number }[] }>('carl', 'PUT', `/vaults/${vault.id}/root`, { repo_id: repoId });
      mounts.carl = v.mounts[0]!.id;
      const carl = connect((await liveId('carl', 'carl', 'Inbox.md')).id, 'carl');
      await carl.synced;
      const revoked = notice(carl);
      await ok('marcel', 'DELETE', `/repos/${repoId}/owners/carl`);
      expect(await revoked).toEqual({ event: 'revoked' });
    });

    it('close every connection of an account that is disabled', async () => {
      const bob = connect((await liveId('bob', 'bob', 'Route.md')).id, 'bob');
      await bob.synced;
      const revoked = notice(bob);
      const users = await ok<{ id: number; username: string }[]>('admin', 'GET', '/admin/users');
      await ok('admin', 'POST', `/admin/users/${users.find((u) => u.username === 'bob')!.id}/disable`);
      expect(await revoked).toEqual({ event: 'revoked' });
    });
  });

  it('check the share again on every connection', async () => {
    const { id } = await liveId('anna', 'anna', 'Packing.md');
    await ok('marcel', 'DELETE', `/shares/${shareToAnna}`);
    expect(await connect(id, 'anna').failed).toBeTruthy();
  });

  it('write open documents into the working copy when the service stops', async () => {
    const { id } = await liveId('marcel', 'marcel', 'Inbox.md');
    const marcel = connect(id, 'marcel');
    await marcel.synced;
    marcel.text.insert(marcel.text.length, 'last words\n');
    await new Promise((r) => setTimeout(r, 200));
    await live.close();
    expect(await inWork('Inbox.md')).toBe('private\nlast words\n');
  });

  it('answer 404 to a WebSocket upgrade anywhere but /live', async () => {
    const refused = await new Promise<boolean>((resolve) => {
      const ws = new WebSocket(`ws://${base}/elsewhere`);
      ws.onopen = () => resolve(false);
      ws.onerror = () => resolve(true);
    });
    expect(refused).toBe(true);
  });
});
