import { HocuspocusProvider, HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import type { LiveResponse } from '@vault-colab/shared';
import { expect, it } from 'vitest';
import * as Y from 'yjs';
import { DEFAULT_LIVE_LIMITS } from '../src/live.ts';
import { b64, useService } from './service.ts';

const s = useService({ serve: { live: {} } });

// After a lost connection, all the open notes bind again at the same time, on
// one new socket. Each note sends its sync step and its cursor immediately
// after the token, before the answer of the service. All of these messages wait
// in one queue. The service rejects the notes above the limit, but does not
// close the socket for the others.
it('keeps the socket when more notes open together than the limit permits', async () => {
  const { mount } = await s.vaultWithRepo('admin', 'Notes');
  const paths = Array.from({ length: DEFAULT_LIVE_LIMITS.documentsPerSocket + 5 }, (_, i) => `${i}.md`);
  for (let i = 0; i < paths.length; i += 40) {
    await s.ok('admin', 'POST', `/mounts/${mount}/changes`, {
      changes: paths.slice(i, i + 40).map((path) => ({ op: 'create', path, content: b64(path) })),
    });
  }
  const ids: string[] = [];
  for (const path of paths) ids.push((await s.ok<LiveResponse>('admin', 'POST', `/mounts/${mount}/live`, { path })).id);

  const ws = new HocuspocusProviderWebsocket({ url: `${s.url.replace(/^http/, 'ws')}/live`, maxAttempts: 1 });
  try {
    const outcomes = await Promise.all(
      ids.map(
        (name) =>
          new Promise<string>((resolve) => {
            const provider = new HocuspocusProvider({
              websocketProvider: ws,
              name,
              document: new Y.Doc(),
              token: s.tokens.admin!,
              onSynced: () => resolve('synced'),
              onAuthenticationFailed: ({ reason }) => resolve(reason),
              onClose: ({ event }) => resolve(`closed: ${event.reason}`),
            });
            provider.awareness!.setLocalStateField('user', { name: 'admin' });
            provider.attach();
          }),
      ),
    );
    const count = (what: string) => outcomes.filter((o) => o === what).length;
    expect({ synced: count('synced'), refused: count('too_many_documents') }).toEqual({
      synced: DEFAULT_LIVE_LIMITS.documentsPerSocket,
      refused: 5,
    });
  } finally {
    ws.destroy();
  }
}, 30_000);
