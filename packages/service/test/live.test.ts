import { join } from 'node:path';
import { HocuspocusProvider, HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import type { LiveResponse, TreeResponse, UnsavedResponse } from '@vault-collab/shared';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { git } from '../src/git/exec.ts';
import { b64, until, useService } from './service.ts';

const s = useService({
  people: ['marcel', 'anna', 'bob', 'eve'],
  // The delay is longer than the default, to show the pause before a write into the working copy.
  serve: { live: { debounceMs: 3000, maxDebounceMs: 20_000, retryMs: 500, pollMs: 300 } },
});
const wsUrl = () => s.url.replace(/^http/, 'ws');
const mounts: Record<string, number> = {};
let shareToAnna = 0;
let remote = '';
const providers: HocuspocusProvider[] = [];
let plan: Record<'marcel' | 'anna', ReturnType<typeof connect>>;
let notes: ReturnType<typeof connect>;

const liveId = (who: string, mount: string, path: string) =>
  s.ok<LiveResponse>(who, 'POST', `/mounts/${mounts[mount]}/live`, { path });

beforeAll(async () => {
  // Marcel owns a repo. He shares Projects/Trip with Anna (can edit) and Bob
  // (read only). Eve has her own vault and no share.
  remote = await s.newRemote('marcel');
  const repo = await s.ok<{ id: number }>('marcel', 'POST', '/repos', { url: remote, auth_kind: 'none' });
  await s.ok('marcel', 'POST', `/repos/${repo.id}/verify`);
  for (const name of ['marcel', 'anna', 'bob', 'eve']) {
    const vault = await s.ok<{ id: number }>(name, 'POST', '/vaults', { name: 'Notes' });
    if (name === 'marcel') {
      const v = await s.ok<{ mounts: { id: number }[] }>(name, 'PUT', `/vaults/${vault.id}/root`, { repo_id: repo.id });
      mounts.marcel = v.mounts[0]!.id;
    } else {
      mounts[`${name}Vault`] = vault.id;
    }
  }
  await s.ok('marcel', 'POST', `/mounts/${mounts.marcel}/changes`, {
    changes: [
      { op: 'create', path: 'Projects/Trip/Packing.md', content: b64('- tent\n') },
      { op: 'create', path: 'Projects/Trip/Route.md', content: b64('north\n') },
      { op: 'create', path: 'Projects/Trip/map.canvas', content: b64('{}\n') },
      { op: 'create', path: 'Inbox.md', content: b64('private\n') },
    ],
  });
  await s.ok('marcel', 'POST', `/mounts/${mounts.marcel}/save`);
  for (const [name, mode] of [
    ['anna', 'rw'],
    ['bob', 'ro'],
  ] as const) {
    const share = await s.ok<{ id: number }>('marcel', 'POST', '/shares', {
      repo_id: repo.id,
      path: 'Projects/Trip',
      recipient: name,
      mode,
    });
    if (name === 'anna') shareToAnna = share.id;
    const mount = await s.ok<{ id: number }>(name, 'POST', `/shares/${share.id}/mounts`, {
      vault_id: mounts[`${name}Vault`],
      name: 'Trip',
    });
    mounts[name] = mount.id;
  }
});

afterAll(() => {
  for (const p of providers) {
    p.destroy();
    p.configuration.websocketProvider.destroy();
  }
});

/** The same as the plugin: the first message contains the session token. */
function connect(documentId: string, who: string) {
  const websocketProvider = new HocuspocusProviderWebsocket({ url: `${wsUrl()}/live`, maxAttempts: 1 });
  const document = new Y.Doc();
  let failure: (reason: string) => void = () => {};
  const failed = new Promise<string>((resolve) => {
    failure = resolve;
  });
  const provider = new HocuspocusProvider({
    websocketProvider,
    name: documentId,
    document,
    token: s.tokens[who] ?? who,
    onAuthenticationFailed: ({ reason }) => failure(reason),
  });
  // A provider on its own new socket attaches automatically. On a shared socket, the code must attach it.
  provider.attach();
  providers.push(provider);
  const synced = new Promise<void>((resolve) => provider.on('synced', () => resolve()));
  const leave = () => {
    provider.destroy();
    websocketProvider.destroy();
  };
  return { provider, document, text: document.getText('content'), synced, failed, leave };
}

/** The file on the branch on the Git host. */
const inGit = async (path: string) =>
  (
    await git(['show', `main:${path}`], { cwd: remote }).catch(() => ({ stdout: Buffer.from('<missing>') }))
  ).stdout.toString();
/** The file in the working copy, saved or not saved. */
const inWork = async (path: string) => {
  const tree = await s.ok<TreeResponse>('marcel', 'GET', `/mounts/${mounts.marcel}/tree`);
  const file = tree.files.find((f) => f.path === path);
  if (!file) return '<missing>';
  const res = await fetch(`${s.url}/mounts/${mounts.marcel}/blob/${file.sha}`, {
    headers: { authorization: `Bearer ${s.tokens.marcel}` },
  });
  return res.text();
};
const commitsOf = async (path: string) =>
  Number((await git(['rev-list', '--count', 'main', '--', path], { cwd: remote })).stdout.toString());

describe('live document ids', () => {
  it('are the same for the owner and a recipient, and are different for each file', async () => {
    const owner = await liveId('marcel', 'marcel', 'Projects/Trip/Packing.md');
    const recipient = await liveId('anna', 'anna', 'Packing.md');
    expect(owner).toEqual({ id: recipient.id, mode: 'rw' });
    expect((await liveId('bob', 'bob', 'Packing.md')).mode).toBe('ro');
    expect((await liveId('anna', 'anna', 'Route.md')).id).not.toBe(owner.id);
    expect(owner.id).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it('are available only for Markdown notes in a mount of the user', async () => {
    const canvas = await s.call<{ error: string }>('anna', 'POST', `/mounts/${mounts.anna}/live`, {
      path: 'map.canvas',
    });
    expect(canvas.status).toBe(400);
    const outside = await s.call('anna', 'POST', `/mounts/${mounts.anna}/live`, { path: '../Inbox.md' });
    expect(outside.status).toBe(400);
    const foreign = await s.call('eve', 'POST', `/mounts/${mounts.marcel}/live`, { path: 'Inbox.md' });
    expect(foreign.status).toBe(404);
  });
});

describe('live documents through the WebSocket, on the same port as the API', () => {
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

    expect((await fetch(`${s.url}/healthz`)).status).toBe(200);
    expect((await s.call('anna', 'GET', '/me')).status).toBe(200);
  });

  it('discard the writes of a read-only share, which still sees the text', async () => {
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

  it('reject an id that the user did not receive, or that is for a different file', async () => {
    const packing = await liveId('marcel', 'marcel', 'Projects/Trip/Packing.md');
    expect(await connect(packing.id, 'eve').failed).toBe('forbidden');
    const inbox = await liveId('marcel', 'marcel', 'Inbox.md');
    expect(await connect(inbox.id, 'anna').failed).toBeTruthy();
    expect(await connect('made-up-document-id', 'anna').failed).toBeTruthy();
  });

  it('reject an ended or expired session, and a token that is not a session', async () => {
    const { id } = await liveId('anna', 'anna', 'Packing.md');
    await s.session('anna', 'anna-password', 'annaEnded', 'annaEnded');
    await s.ok('annaEnded', 'POST', '/logout');
    expect(await connect(id, 'annaEnded').failed).toBeTruthy();
    await s.session('anna', 'anna-password', 'annaStale', 'annaStale');
    s.db.run("UPDATE sessions SET expires_at = '2000-01-01T00:00:00.000Z' WHERE device_name = 'annaStale'");
    expect(await connect(id, 'annaStale').failed).toBeTruthy();
    expect(await connect(id, 'not-a-session-token').failed).toBe('unauthenticated');
  });

  it('load the note from the working copy, write the edits of the two users after a pause, and save them as one commit', async () => {
    await s.ok('marcel', 'POST', `/mounts/${mounts.marcel}/changes`, {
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
    // There is no write before the pause.
    await new Promise((r) => setTimeout(r, 1000));
    expect(await inWork('Projects/Trip/Plan.md')).toBe('one\ntwo\nthree\n');

    for (let i = 0; i < 100 && (await inWork('Projects/Trip/Plan.md')) !== expected; i++) {
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(await inWork('Projects/Trip/Plan.md')).toBe(expected);
    // The text is only in the working copy until a user saves.
    expect(await inGit('Projects/Trip/Plan.md')).toBe('<missing>');
    expect(await commitsOf('Projects/Trip/Plan.md')).toBe(before);
    await s.ok('anna', 'POST', `/mounts/${mounts.anna}/save`);
    expect(await inGit('Projects/Trip/Plan.md')).toBe(expected);
    const log = (
      await git(['log', '-1', '--format=%an|%cn|%B', 'main', '--', 'Projects/Trip/Plan.md'], { cwd: remote })
    ).stdout.toString();
    // Earlier tests left other unsaved files in the folder. The save also includes them.
    expect(log).toMatch(/^Marcel\|Vault Collab\|anna: saved \d+ files via Vault Collab/);
    expect(log).toContain('Co-authored-by: Anna <anna@users.noreply.collab.example>');
  });

  it('put a push from a different client into the document, and keep the live edits', async () => {
    // A different Git client changes the last line while Marcel edits the second line.
    const clone = join(s.root, 'outside');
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

  it('write into the working copy immediately after the last editor leaves', async () => {
    plan.marcel.text.insert(0, '# Plan\n');
    await until(() => plan.anna.text.toString().startsWith('# Plan\n'));
    plan.marcel.leave();
    plan.anna.leave();
    // This is much earlier than the end of the pause.
    let committed = false;
    for (let i = 0; i < 15 && !committed; i++) {
      await new Promise((r) => setTimeout(r, 100));
      committed = (await inWork('Projects/Trip/Plan.md')).startsWith('# Plan\n');
    }
    expect(committed).toBe(true);
  });

  it('show a Sync now from a device without live editing in the open note', async () => {
    await s.ok('marcel', 'POST', `/mounts/${mounts.marcel}/changes`, {
      changes: [{ op: 'create', path: 'Projects/Trip/Notes.md', content: b64('a\nb\n') }],
    });
    const { id } = await liveId('anna', 'anna', 'Notes.md');
    notes = connect(id, 'anna');
    await notes.synced;
    expect(notes.text.toString()).toBe('a\nb\n');
    const tree = await s.ok<{ files: { path: string; sha: string }[] }>(
      'marcel',
      'GET',
      `/mounts/${mounts.marcel}/tree`,
    );
    const sha = tree.files.find((f) => f.path === 'Projects/Trip/Notes.md')!.sha;
    await s.ok('marcel', 'POST', `/mounts/${mounts.marcel}/changes`, {
      changes: [{ op: 'update', path: 'Projects/Trip/Notes.md', sha, content: b64('a\nb\nfrom a sync\n') }],
    });
    expect(await until(() => notes.text.toString() === 'a\nb\nfrom a sync\n')).toBe(true);
  });

  it('keep the live text in a conflict copy when Git changed the same lines, also text that comes during the write', async () => {
    const path = 'Projects/Trip/Stove.md';
    await s.ok('marcel', 'POST', `/mounts/${mounts.marcel}/changes`, {
      changes: [{ op: 'create', path, content: b64('tent\nstove\n') }],
    });
    const { id } = await liveId('anna', 'anna', 'Stove.md');
    const note = connect(id, 'anna');
    await note.synced;
    const notices: { event: string; copy?: string }[] = [];
    note.provider.on('stateless', ({ payload }: { payload: string }) => notices.push(JSON.parse(payload)));
    note.text.insert('tent\nstove'.length, ', gas');
    await until(() => note.provider.unsyncedChanges === 0);

    // Anna types while the service writes the copy.
    const commit = s.parts.live.commit;
    let failures = 1;
    const spy = vi.spyOn(s.parts.live, 'commit').mockImplementation(async (...args) => {
      const [, file, base] = args;
      if (file.includes('(conflict') && base === null) {
        note.text.insert('tent\nstove, gas'.length, ' or wood');
        await until(() => note.provider.unsyncedChanges === 0);
      } else if (file.includes('(conflict') && failures-- > 0) throw new Error('the disk is full');
      return commit(...args);
    });
    const tree = () => s.ok<TreeResponse>('marcel', 'GET', `/mounts/${mounts.marcel}/tree`);
    const { sha } = (await tree()).files.find((f) => f.path === path)!;
    await s.ok('marcel', 'POST', `/mounts/${mounts.marcel}/changes`, {
      changes: [{ op: 'update', path, sha, content: b64('tent\nstove, petrol\n') }],
    });
    expect(await until(() => note.text.toString() === 'tent\nstove, petrol\n')).toBe(true);
    note.leave();
    const copies = async () => (await tree()).files.filter((f) => f.path.startsWith('Projects/Trip/Stove (conflict'));
    let text = '';
    for (let i = 0; i < 50 && !text.includes('wood'); i++) {
      await new Promise((r) => setTimeout(r, 100));
      const [copy] = await copies();
      text = copy ? await inWork(copy.path) : '';
    }
    spy.mockRestore();
    expect(text).toBe('tent\nstove, gas or wood\n');
    expect(await copies()).toHaveLength(1);
    expect((await copies())[0]!.path).toMatch(/ anna\)\.md$/);
    expect(notices).toEqual([{ event: 'conflict', copy: (await copies())[0]!.path.split('/').pop() }]);
    expect(await inWork(path)).toBe('tent\nstove, petrol\n');
  });

  it('close a document when its last editor leaves while the service reads a change from Git', async () => {
    const path = 'Projects/Trip/Closed.md';
    await s.ok('marcel', 'POST', `/mounts/${mounts.marcel}/changes`, {
      changes: [{ op: 'create', path, content: b64('one\n') }],
    });
    const { id } = await liveId('anna', 'anna', 'Closed.md');
    const note = connect(id, 'anna');
    await note.synced;
    const { load } = s.parts.live;
    const spy = vi.spyOn(s.parts.live, 'load').mockImplementation(async (repoId, file) => {
      if (file === path) {
        note.leave();
        await until(() => s.live!.hocuspocus.documents.get(id)?.getConnectionsCount() === 0);
        await new Promise((r) => setTimeout(r, 100));
      }
      return load(repoId, file);
    });
    await s.ok('marcel', 'POST', `/mounts/${mounts.marcel}/changes`, {
      changes: [{ op: 'create', path: 'Projects/Trip/Other.md', content: b64('other\n') }],
    });
    const closed = await until(() => !s.live!.hocuspocus.documents.has(id));
    spy.mockRestore();
    expect(closed).toBe(true);
  });

  it('apply a revert of the note, also of typed text in the working copy, and save none of it', async () => {
    await s.ok('marcel', 'POST', `/mounts/${mounts.marcel}/changes`, {
      changes: [{ op: 'create', path: 'Projects/Trip/Reverted.md', content: b64('one\n') }],
    });
    await s.ok('marcel', 'POST', `/mounts/${mounts.marcel}/save`);
    const { id } = await liveId('anna', 'anna', 'Reverted.md');
    const note = connect(id, 'anna');
    await note.synced;
    note.text.insert(note.text.length, 'two, typed by Anna\n');
    // The text went into the working copy after the pause. It is unsaved, and Anna is the user who changed it.
    for (let i = 0; i < 100 && (await inWork('Projects/Trip/Reverted.md')) === 'one\n'; i++) {
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(await inWork('Projects/Trip/Reverted.md')).toBe('one\ntwo, typed by Anna\n');

    const { reverted } = await s.ok<{ reverted: number }>('marcel', 'POST', `/mounts/${mounts.marcel}/revert`, {
      paths: ['Projects/Trip/Reverted.md'],
    });
    expect(reverted).toBe(1);
    expect(await until(() => note.text.toString() === 'one\n')).toBe(true);
    expect(await inWork('Projects/Trip/Reverted.md')).toBe('one\n');
    const unsaved = await s.ok<UnsavedResponse>('anna', 'GET', `/mounts/${mounts.anna}/unsaved`);
    expect(unsaved.files.map((f) => f.path)).not.toContain('Reverted.md');
    // The text is still not there after the next pause of the note.
    await new Promise((r) => setTimeout(r, 3500));
    expect(await inWork('Projects/Trip/Reverted.md')).toBe('one\n');
    note.leave();
  });

  it('show a push from a different Git client after the next fetch', async () => {
    await s.ok('marcel', 'POST', `/mounts/${mounts.marcel}/save`);
    const clone = join(s.root, 'outside');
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

  it('tell the editors that a note was deleted in Git, and close it', async () => {
    const gone = new Promise<string>((resolve) =>
      notes.provider.on('stateless', ({ payload }: { payload: string }) => resolve(payload)),
    );
    const tree = await s.ok<{ files: { path: string; sha: string }[] }>(
      'marcel',
      'GET',
      `/mounts/${mounts.marcel}/tree`,
    );
    const sha = tree.files.find((f) => f.path === 'Projects/Trip/Notes.md')!.sha;
    await s.ok('marcel', 'POST', `/mounts/${mounts.marcel}/changes`, {
      changes: [{ op: 'delete', path: 'Projects/Trip/Notes.md', sha }],
    });
    expect(JSON.parse(await gone)).toEqual({ event: 'gone' });
    expect(await until(() => !s.live!.hocuspocus.documents.has(notes.provider.configuration.name))).toBe(true);
  });

  describe('apply access changes to open connections', () => {
    let repoId = 0;
    let doraShare = 0;
    let packing = '';

    /** The next stateless message that a client gets. */
    const notice = (client: ReturnType<typeof connect>) =>
      new Promise<unknown>((resolve) =>
        client.provider.on('stateless', ({ payload }: { payload: string }) => resolve(JSON.parse(payload))),
      );

    beforeAll(async () => {
      repoId = (await s.ok<{ repos: { id: number }[] }>('marcel', 'GET', '/me')).repos[0]!.id;
      for (const name of ['dora', 'carl']) await s.register(name);
      const vault = await s.ok<{ id: number }>('dora', 'POST', '/vaults', { name: 'Notes' });
      doraShare = (
        await s.ok<{ id: number }>('marcel', 'POST', '/shares', {
          repo_id: repoId,
          path: 'Projects/Trip',
          recipient: 'dora',
          mode: 'rw',
        })
      ).id;
      mounts.dora = (
        await s.ok<{ id: number }>('dora', 'POST', `/shares/${doraShare}/mounts`, { vault_id: vault.id, name: 'Trip' })
      ).id;
      packing = (await liveId('dora', 'dora', 'Packing.md')).id;
      await liveId('marcel', 'marcel', 'Projects/Trip/Packing.md');
    });

    it('make a connection read-only when its share becomes read-only, and then editable again', async () => {
      const marcel = connect(packing, 'marcel');
      const dora = connect(packing, 'dora');
      await Promise.all([marcel.synced, dora.synced]);
      const toRo = notice(dora);
      await s.ok('marcel', 'PATCH', `/shares/${doraShare}`, { mode: 'ro' });
      expect(await toRo).toEqual({ event: 'mode', mode: 'ro' });
      dora.text.insert(0, 'while read-only\n');
      expect(await until(() => marcel.text.toString().includes('while read-only'), 500)).toBe(false);
      dora.leave();

      // The editor of the plugin accepts no edits while it is read-only. The second device of Dora made no edits.
      const doraPhone = connect(packing, 'dora');
      await doraPhone.synced;
      const toRw = notice(doraPhone);
      await s.ok('marcel', 'PATCH', `/shares/${doraShare}`, { mode: 'rw' });
      expect(await toRw).toEqual({ event: 'mode', mode: 'rw' });
      doraPhone.text.insert(0, 'editable again\n');
      expect(await until(() => marcel.text.toString().includes('editable again'))).toBe(true);
      marcel.leave();
      doraPhone.leave();
    });

    it('close a connection when its session ends', async () => {
      await s.session('dora', 'dora-password', 'doraPhone', 'doraPhone');
      const phone = connect(packing, 'doraPhone');
      await phone.synced;
      const revoked = notice(phone);
      const sessions = await s.ok<{ id: number; device_name: string }[]>('dora', 'GET', '/sessions');
      await s.ok('dora', 'DELETE', `/sessions/${sessions.find((x) => x.device_name === 'doraPhone')!.id}`);
      expect(await revoked).toEqual({ event: 'revoked' });
    });

    it('close a connection when its share is stopped', async () => {
      const dora = connect(packing, 'dora');
      await dora.synced;
      const revoked = notice(dora);
      await s.ok('marcel', 'DELETE', `/shares/${doraShare}`);
      expect(await revoked).toEqual({ event: 'revoked' });
    });

    it('close a connection of an owner after their removal', async () => {
      await s.ok('marcel', 'POST', `/repos/${repoId}/owners`, { username: 'carl' });
      const vault = await s.ok<{ id: number }>('carl', 'POST', '/vaults', { name: 'Shared repo' });
      const v = await s.ok<{ mounts: { id: number }[] }>('carl', 'PUT', `/vaults/${vault.id}/root`, {
        repo_id: repoId,
      });
      mounts.carl = v.mounts[0]!.id;
      const carl = connect((await liveId('carl', 'carl', 'Inbox.md')).id, 'carl');
      await carl.synced;
      const revoked = notice(carl);
      await s.ok('marcel', 'DELETE', `/repos/${repoId}/owners/carl`);
      expect(await revoked).toEqual({ event: 'revoked' });
    });

    it('close all the connections of a disabled account', async () => {
      const bob = connect((await liveId('bob', 'bob', 'Route.md')).id, 'bob');
      await bob.synced;
      const revoked = notice(bob);
      const users = await s.ok<{ id: number; username: string }[]>('admin', 'GET', '/admin/users');
      await s.ok('admin', 'POST', `/admin/users/${users.find((u) => u.username === 'bob')!.id}/disable`);
      expect(await revoked).toEqual({ event: 'revoked' });
    });
  });

  it('examine the share again at each connection', async () => {
    const { id } = await liveId('anna', 'anna', 'Packing.md');
    await s.ok('marcel', 'DELETE', `/shares/${shareToAnna}`);
    expect(await connect(id, 'anna').failed).toBeTruthy();
  });

  it('write open documents into the working copy when the service stops', async () => {
    const { id } = await liveId('marcel', 'marcel', 'Inbox.md');
    const marcel = connect(id, 'marcel');
    await marcel.synced;
    marcel.text.insert(marcel.text.length, 'last words\n');
    await new Promise((r) => setTimeout(r, 200));
    // The last commit changes the head, but documents do not follow it. No git process runs after close().
    const load = vi.spyOn(s.parts.live, 'load');
    await s.live!.close();
    await new Promise((r) => setTimeout(r, 200));
    expect(load).not.toHaveBeenCalled();
    expect(await inWork('Inbox.md')).toBe('private\nlast words\n');
  });

  it('answer 404 to a WebSocket upgrade on all paths but /live', async () => {
    const refused = await new Promise<boolean>((resolve) => {
      const ws = new WebSocket(`${wsUrl()}/elsewhere`);
      ws.onopen = () => resolve(false);
      ws.onerror = () => resolve(true);
    });
    expect(refused).toBe(true);
  });
});
