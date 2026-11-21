// Two Hocuspocus clients edit one document through the service's /live
// WebSocket and must see each other's text. Run by smoke.sh against the
// container; exits non-zero on failure.
//
//   node scripts/docker/live-client.ts ws://127.0.0.1:18787/live <session token>

import { HocuspocusProvider, HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import * as Y from 'yjs';

const [url, token] = process.argv.slice(2);
if (!url || !token) throw new Error('usage: live-client.ts <ws url> <session token>');

function client() {
  const websocketProvider = new HocuspocusProviderWebsocket({ url, maxAttempts: 1 });
  const document = new Y.Doc();
  const provider = new HocuspocusProvider({ websocketProvider, name: 'smoke', document, token });
  provider.attach();
  const synced = new Promise<void>((resolve) => provider.on('synced', () => resolve()));
  return { provider, websocketProvider, text: document.getText('content'), synced };
}

const timeout = setTimeout(() => {
  console.error('live: timed out');
  process.exit(1);
}, 10_000);

const [a, b] = [client(), client()];
await Promise.all([a.synced, b.synced]);
a.text.insert(0, 'live from the container\n');
while (b.text.toString() !== 'live from the container\n') await new Promise((r) => setTimeout(r, 20));
clearTimeout(timeout);
for (const c of [a, b]) {
  c.provider.destroy();
  c.websocketProvider.destroy();
}
console.log('live: two clients synced');
