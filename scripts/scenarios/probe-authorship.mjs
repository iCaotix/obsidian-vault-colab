// Finding V5 (X12): what work_changes counts. Alice writes a 2,000-byte note, Bob changes one
// character three times (three syncs). Then the unsaved list shows the bytes for each user.
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { api, login, RESULTS_DIR } from './lib.mjs';

const out = [];
const say = (line) => {
  console.log(line);
  out.push(line);
};
const alice = await login('alice', 'probe'),
  bob = await login('bob', 'probe');
const M = (await api(alice, 'GET', '/me')).vaults
  .find((v) => v.name === 'Alice')
  .mounts.find((m) => m.kind === 'root').id;
const bobMount = (await api(bob, 'GET', '/me')).vaults.flatMap((v) => v.mounts).find((m) => m.shared_by).id;
const P = 'Projects/Trip/probe-authorship.md',
  BP = 'probe-authorship.md';
const b64 = (s) => Buffer.from(s).toString('base64');
const text = `# Plan\n${'Alice wrote this. '.repeat(110)}\n`;
await api(alice, 'POST', `/mounts/${M}/changes`, { changes: [{ op: 'create', path: P, content: b64(text) }] });
const shaOf = async () => (await api(bob, 'GET', `/mounts/${bobMount}/tree`)).files.find((f) => f.path === BP).sha;
for (const c of ['a', 'b', 'c'])
  await api(bob, 'POST', `/mounts/${bobMount}/changes`, {
    changes: [{ op: 'update', path: BP, sha: await shaOf(), content: b64(`${text.slice(0, -2) + c}\n`) }],
  });
const unsaved = await api(alice, 'GET', `/mounts/${M}/unsaved`);
say(`note: ${Buffer.byteLength(text)} bytes; Bob changed 1 character 3 times`);
say(
  JSON.stringify(unsaved, null, 1)
    .split('\n')
    .filter((l) => /probe-authorship|username|bytes/.test(l))
    .join('\n'),
);
const sha = (await api(alice, 'GET', `/mounts/${M}/tree`)).files.find((f) => f.path === P).sha;
await api(alice, 'POST', `/mounts/${M}/changes`, { changes: [{ op: 'delete', path: P, sha }] });

writeFileSync(path.join(RESULTS_DIR, 'probe-authorship.txt'), `${out.join('\n')}\n`);
