import { HocuspocusProvider, HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import type { LiveResponse } from '@vault-colab/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { b64, useService } from './service.ts';

// Access over the WebSocket, step 5, with limits small enough to reach.

const s = useService({
  people: ['zed'],
  serve: {
    live: { limits: { documentsPerSocket: 2, socketsPerUser: 3, messagesPerMinute: 30, maxDocumentChars: 100 } },
  },
});
const mounts: Record<string, number> = {};
const sockets: HocuspocusProviderWebsocket[] = [];

/** A vault of `who`'s with a repo of their own holding `notes`, as its root. */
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

/** Open one note on a socket; resolves to 'synced', or to the reason it was refused or closed. */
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
  it('refuse a document past the documents per socket', async () => {
    const shared = socket();
    expect(await open('admin', 'a.md', shared).outcome).toBe('synced');
    expect(await open('admin', 'b.md', shared).outcome).toBe('synced');
    expect(await open('admin', 'c.md', shared).outcome).toBe('too_many_documents');
    // A socket of its own is fine.
    expect(await open('admin', 'c.md').outcome).toBe('synced');
  });

  it("refuse a socket past the user's sockets, and leave other users alone", async () => {
    expect(await open('admin', 'a.md').outcome).toBe('synced');
    expect(await open('admin', 'a.md').outcome).toBe('too_many_connections');
    expect(await open('zed', 'a.md').outcome).toBe('synced');
  });

  it('close a document connection that sends too many messages, and not the others', async () => {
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

  it('keep a note over the size cap from going live, and stop a document that grows past it', async () => {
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
