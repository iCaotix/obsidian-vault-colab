// Finding V4: cost of one blob GET against the number of unsaved files in the working copy.
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { api, login, RESULTS_DIR, SERVICE } from './lib.mjs';

const out = [];
const say = (line) => {
  console.log(line);
  out.push(line);
};
const t = await login('alice', 'probe');
const M = (await api(t, 'GET', '/me')).vaults.find((v) => v.name === 'Alice').mounts.find((m) => m.kind === 'root').id;
const DIR = 'Z/probe/';
const body = (i) => Buffer.from(`# Note ${i}\n${'text '.repeat(100)}${i}\n`).toString('base64');
const get = async (sha) => {
  const r = await fetch(`${SERVICE}/mounts/${M}/blob/${sha}`, { headers: { authorization: `Bearer ${t}` } });
  if (!r.ok) throw new Error(`${r.status}`);
  await r.arrayBuffer();
};
const probe = async (label) => {
  const tree = await api(t, 'GET', `/mounts/${M}/tree`);
  const _unsaved = await api(t, 'GET', `/mounts/${M}/unsaved`).catch(() => null);
  const sample = tree.files.slice(0, 40),
    ms = [];
  for (const f of sample) {
    const s = performance.now();
    await get(f.sha);
    ms.push(performance.now() - s);
  }
  ms.sort((a, b) => a - b);
  say(`${label}: tree ${tree.files.length} files, median blob GET ${ms[20].toFixed(1)} ms`);
};
await probe('now');
const made = [];
for (const n of [250, 500, 1000, 2000]) {
  while (made.length < n) {
    const batch = Array.from({ length: 50 }, (_, j) => `${DIR}note ${made.length + j}.md`);
    const _res = await api(t, 'POST', `/mounts/${M}/changes`, {
      changes: batch.map((p, j) => ({ op: 'create', path: p, content: body(made.length + j) })),
    });
    made.push(...batch);
  }
  await probe(`+${n} unsaved`);
}
const tree = await api(t, 'GET', `/mounts/${M}/tree`);
const mine = tree.files.filter((f) => f.path.startsWith(DIR));
for (let i = 0; i < mine.length; i += 50)
  await api(t, 'POST', `/mounts/${M}/changes`, {
    changes: mine.slice(i, i + 50).map((f) => ({ op: 'delete', path: f.path, sha: f.sha })),
  });
await probe('after delete');

writeFileSync(path.join(RESULTS_DIR, 'probe-blob-cost.txt'), `${out.join('\n')}\n`);
