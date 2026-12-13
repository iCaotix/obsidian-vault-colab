import { HocuspocusProvider, HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import type { LiveResponse } from '@vault-colab/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { b64, useService } from './service.ts';

// Access over the WebSocket, step 5, with small limits that a test can reach.

const s = useService({
  people: ['zed'],
  serve: {
    live: { limits: { documentsPerSocket: 2, socketsPerUser: 3, messagesPerMinute: 30, maxDocumentChars: 100 } },
  },
});
const mounts: Record<string, number> = {};
const sockets: HocuspocusProviderWebsocket[] = [];

/** A vault of `who` with its own repo, which contains `notes`, as its root. */
async function vaultWithNotes(who: string, notes: Record<string, string>) {
  mounts[who] = (await s.vaultWithRepo(who, 'Notes')).mount;
  await s.ok(who, 'POST', `/mounts/${mounts[who]}/changes`, {
    changes: Object.entries(notes).map(([path, text]) => ({ op: 'create', path, content: b64(text) })),
  });
}

const socket = () => {
  const ws = new HocuspocusProviderWebsocket({ url: `${s.url.replace(/^http/, 'ws')}/live`, maxAttempts: 1 });
  sockets.push(ws);
  return ws;
};

/** Opens one note on a socket. Resolves to 'synced', or to the reason why the service rejected or closed it. */
function open(who: string, path: string, on = socket()) {
  const document = new Y.Doc();
  const outcome = (async () => {
    const { id } = await s.ok<LiveResponse>(who, 'POST', `/mounts/${mounts[who]}/live`, { path });
    return new Promise<string>((resolve) => {
      const provider = new HocuspocusProvider({
        websocketProvider: on,
        name: id,
        document,
        token: s.tokens[who]!,
        onAuthenticationFailed: ({ reason }) => resolve(reason),
        onSynced: () => resolve('synced'),
        onClose: ({ event }) => resolve(event.reason),
      });
      provider.attach();
      closed.set(
        document,
        new Promise((r) => provider.on('close', ({ event }: { event: { reason: string } }) => r(event.reason))),
      );
    });
  })();
  return { document, text: document.getText('content'), outcome };
}
const closed = new WeakMap<Y.Doc, Promise<string>>();

beforeAll(async () => {
  const notes = { 'a.md': 'a\n', 'b.md': 'b\n', 'c.md': 'c\n', 'long.md': 'x'.repeat(150), 'near.md': 'y'.repeat(90) };
  await vaultWithNotes('admin', notes);
  await vaultWithNotes('zed', notes);
});

afterAll(() => {
  for (const ws of sockets) ws.destroy();
});

describe('live limits', () => {
  it('reject a document above the maximum number for each socket', async () => {
    const shared = socket();
    expect(await open('admin', 'a.md', shared).outcome).toBe('synced');
    expect(await open('admin', 'b.md', shared).outcome).toBe('synced');
    expect(await open('admin', 'c.md', shared).outcome).toBe('too_many_documents');
    // A separate socket is accepted.
    expect(await open('admin', 'c.md').outcome).toBe('synced');
  });

  it('reject a socket above the maximum number for the user, and do not change other users', async () => {
    expect(await open('admin', 'a.md').outcome).toBe('synced');
    expect(await open('admin', 'a.md').outcome).toBe('too_many_connections');
    expect(await open('zed', 'a.md').outcome).toBe('synced');
  });

  it('close a document connection that sends too many messages, and keep the others', async () => {
    const fast = open('zed', 'b.md');
    const calm = open('zed', 'b.md');
    expect(await fast.outcome).toBe('synced');
    expect(await calm.outcome).toBe('synced');
    for (let i = 0; i < 40; i++) {
      fast.text.insert(0, `${i}\n`);
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(await closed.get(fast.document)).toBe('rate_limited');
    calm.text.insert(calm.text.length, 'calm\n');
    const arrived = () =>
      [...s.live!.hocuspocus.documents.values()].some((d) => d.getText('content').toString().endsWith('calm\n'));
    for (let i = 0; i < 50 && !arrived(); i++) await new Promise((r) => setTimeout(r, 20));
    expect(
      [...s.live!.hocuspocus.documents.values()].some((d) => d.getText('content').toString().endsWith('calm\n')),
    ).toBe(true);
  });

  it('do not let a note above the maximum size be live, and stop a document that becomes larger than that', async () => {
    const tooLong = open('zed', 'long.md');
    expect(await tooLong.outcome).not.toBe('synced');
    const near = open('zed', 'near.md');
    expect(await near.outcome).toBe('synced');
    near.text.insert(0, 'z'.repeat(20));
    await new Promise((r) => setTimeout(r, 100));
    near.text.insert(0, 'more');
    expect(await closed.get(near.document)).toBe('too_large');
  });
});
