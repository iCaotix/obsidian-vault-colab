// Two Hocuspocus clients open one note through the /live WebSocket of the
// service. The note must load from the working copy, and each client must see
// the text of the other. When the clients leave, the service must write the
// text. smoke.sh runs it against the container. The exit code is not zero after
// an error.
//
//   node scripts/docker/live-client.ts http://127.0.0.1:18787 <session token> <mount id> <path>

import { HocuspocusProvider, HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import * as Y from 'yjs';

const [base, token, mount, path] = process.argv.slice(2);
if (!base || !token || !mount || !path) throw new Error('usage: live-client.ts <base url> <token> <mount id> <path>');

const timeout = setTimeout(() => {
  console.error('live: timed out');
  process.exit(1);
}, 10_000);

const res = await fetch(`${base}/mounts/${mount}/live`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
  body: JSON.stringify({ path }),
});
if (!res.ok) throw new Error(`live id: ${res.status} ${await res.text()}`);
const { id } = (await res.json()) as { id: string };

function client() {
  const websocketProvider = new HocuspocusProviderWebsocket({
    url: `${base.replace(/^http/, 'ws')}/live`,
    maxAttempts: 1,
  });
  const document = new Y.Doc();
  const provider = new HocuspocusProvider({ websocketProvider, name: id, document, token });
  provider.attach();
  const synced = new Promise<void>((resolve) => provider.on('synced', () => resolve()));
  return { provider, websocketProvider, text: document.getText('content'), synced };
}

const [a, b] = [client(), client()];
await Promise.all([a.synced, b.synced]);
const loaded = a.text.toString();
a.text.insert(loaded.length, 'live from the container\n');
while (b.text.toString() !== `${loaded}live from the container\n`) await new Promise((r) => setTimeout(r, 20));
for (const c of [a, b]) {
  c.provider.destroy();
  c.websocketProvider.destroy();
}
clearTimeout(timeout);
console.log(`live: two clients synced, loaded ${JSON.stringify(loaded)}`);
