import { EVENTS_PATH, type EventMessage } from '@vault-colab/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import { b64, until, useService } from './service.ts';

// Events (design doc: Events) on a real port: who hears about which change.

const s = useService({
  people: ['marcel', 'anna', 'eve'],
  serve: { events: { liveThrottleMs: 2000, authTimeoutMs: 500 } },
});
const mounts: Record<string, number> = {};
let repoId = 0;

const eventsUrl = () => `${s.url.replace(/^http/, 'ws')}${EVENTS_PATH}`;

/** An events socket that records what it hears. */
async function listen(token: string) {
  const ws = new WebSocket(eventsUrl());
  const heard: EventMessage[] = [];
  let closed: { code: number; reason: string } | null = null;
  ws.addEventListener('message', (m) => heard.push(JSON.parse(String(m.data)) as EventMessage));
  ws.addEventListener('close', (e) => {
    closed = { code: e.code, reason: e.reason };
  });
  await new Promise((r) => ws.addEventListener('open', r));
  ws.send(JSON.stringify({ token }));
  const changed = () => heard.filter((m) => m.event === 'changed');
  return { ws, heard, changed, closed: () => closed };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeAll(async () => {
  await s.session('marcel', 'marcel-password', 'marcelPhone', 'marcelPhone');

  // Marcel's repo, Projects/Trip shared with Anna.
  const marcel = await s.vaultWithRepo('marcel', 'Notes');
  repoId = marcel.repo.id;
  mounts.marcel = marcel.mount;
  await s.ok('marcel', 'POST', `/mounts/${mounts.marcel}/changes`, {
    changes: [
      { op: 'create', path: 'Projects/Trip/Packing.md', content: b64('- tent\n') },
      { op: 'create', path: 'Inbox.md', content: b64('private\n') },
    ],
  });
  const share = await s.ok<{ id: number }>('marcel', 'POST', '/shares', {
    repo_id: repoId,
    path: 'Projects/Trip',
    recipient: 'anna',
    mode: 'rw',
  });
  const annaVault = await s.ok<{ id: number }>('anna', 'POST', '/vaults', { name: 'Travel' });
  mounts.anna = (
    await s.ok<{ id: number }>('anna', 'POST', `/shares/${share.id}/mounts`, { vault_id: annaVault.id, name: 'Trip' })
  ).id;
});

describe('events', () => {
  it("tell every device whose mount reaches a changed path, with the mount's new head", async () => {
    const laptop = await listen(s.tokens.marcel!);
    const phone = await listen(s.tokens.marcelPhone!);
    const anna = await listen(s.tokens.anna!);
    const eve = await listen(s.tokens.eve!);
    expect(await until(() => [laptop, phone, anna, eve].every((l) => l.heard.length === 1))).toBe(true);
    expect(laptop.heard[0]).toEqual({ event: 'ready' });

    // Anna's change in the shared folder reaches both of Marcel's devices, and her own.
    const { head } = await s.ok<{ head: string }>('anna', 'POST', `/mounts/${mounts.anna}/changes`, {
      changes: [{ op: 'create', path: 'Route.md', content: b64('north\n') }],
    });
    expect(await until(() => laptop.changed().length === 1 && phone.changed().length === 1)).toBe(true);
    expect(laptop.changed()[0]).toEqual({ event: 'changed', mounts: [{ id: mounts.marcel, head }] });
    expect(await until(() => anna.changed().length === 1)).toBe(true);
    expect(anna.changed()[0]).toEqual({ event: 'changed', mounts: [{ id: mounts.anna, head }] });

    // Marcel's change outside the folder: nothing for Anna, nothing ever for Eve.
    await s.ok('marcel', 'POST', `/mounts/${mounts.marcel}/changes`, {
      changes: [
        {
          op: 'update',
          path: 'Inbox.md',
          sha: await s.sha('marcel', mounts.marcel!, 'Inbox.md'),
          content: b64('mine\n'),
        },
      ],
    });
    expect(await until(() => laptop.changed().length === 2)).toBe(true);
    await sleep(200);
    expect(anna.changed()).toHaveLength(1);
    expect(eve.changed()).toHaveLength(0);
    for (const l of [laptop, phone, anna, eve]) l.ws.close();
  });

  it("hold a live note's writes back, and send them together", async () => {
    const laptop = await listen(s.tokens.marcel!);
    await until(() => laptop.heard.length === 1);
    const row = s.parts.repos.row(repoId)!;
    const marcel = (await s.ok<{ user: { id: number } }>('marcel', 'GET', '/me')).user.id;
    for (const text of ['- tent\n- stove\n', '- tent\n- stove\n- map\n']) {
      await s.parts.repos.stage(
        row,
        [
          {
            op: 'update',
            path: 'Projects/Trip/Packing.md',
            sha: await s.sha('marcel', mounts.marcel!, 'Projects/Trip/Packing.md'),
            content: new TextEncoder().encode(text),
          },
        ],
        new Map([[marcel, 5]]),
        { live: true },
      );
    }
    // Within the 2 s hold: nothing yet; then one event for both writes.
    expect(laptop.changed()).toHaveLength(0);
    expect(await until(() => laptop.changed().length === 1, 4000)).toBe(true);
    await sleep(2500);
    expect(laptop.changed()).toHaveLength(1);
    laptop.ws.close();
  });

  it('send a live note that is new to the repo at once, and hold back its later writes', async () => {
    const laptop = await listen(s.tokens.marcel!);
    await until(() => laptop.heard.length === 1);
    const marcel = (await s.ok<{ user: { id: number } }>('marcel', 'GET', '/me')).user.id;
    const typed = new Map([[marcel, 5]]);
    const first = await s.parts.live.commit(repoId, 'Projects/Trip/New note.md', null, 'hello\n', typed);
    // Well within the 2 s hold: the others' devices lack the file.
    expect(await until(() => laptop.changed().length === 1, 1000)).toBe(true);
    await s.parts.live.commit(repoId, 'Projects/Trip/New note.md', first, 'hello\nmore\n', typed);
    await sleep(500);
    expect(laptop.changed()).toHaveLength(1);
    expect(await until(() => laptop.changed().length === 2, 4000)).toBe(true);
    laptop.ws.close();
  });

  it('close a socket that does not authenticate, and one whose session ends', async () => {
    const stranger = await listen('not a token');
    expect(await until(() => stranger.closed() !== null)).toBe(true);
    expect(stranger.closed()!.code).toBe(4401);

    const silent = new WebSocket(eventsUrl());
    let code = 0;
    silent.addEventListener('close', (e) => {
      code = e.code;
    });
    expect(await until(() => code !== 0, 2000)).toBe(true);
    expect(code).toBe(4401);

    const phone = await listen(s.tokens.marcelPhone!);
    await until(() => phone.heard.length === 1);
    await s.ok('marcelPhone', 'POST', '/logout');
    expect(await until(() => phone.closed() !== null)).toBe(true);
    expect(phone.closed()!.code).toBe(4403);
  });
});
