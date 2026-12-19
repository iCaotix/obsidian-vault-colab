// The speed of the first download (X7). Creates 1,000 notes in the working copy over the API, reads
// their blobs one at a time, 8 at a time and in groups of 100, then deletes them. Run it with
// the same FETCH_INTERVAL_MS as the service.
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { decodeBlobBatch } from '../../packages/shared/src/batch.ts';
import { api, login, RESULTS_DIR, SERVICE } from './lib.mjs';

const out = [];
const say = (line) => {
  console.log(line);
  out.push(line);
};
const t = await login('alice', 'probe');
const M = (await api(t, 'GET', '/me')).vaults.find((v) => v.name === 'Alice').mounts.find((m) => m.kind === 'root').id;
const DIR = 'Z/probe/';
const body = (i) => Buffer.from(`# Note ${i}\n\n${'text '.repeat(100)}${i}\n`).toString('base64');
const paths = Array.from({ length: 1000 }, (_, i) => `${DIR}note ${i}.md`);
let t0 = performance.now();
for (let i = 0; i < paths.length; i += 50)
  await api(t, 'POST', `/mounts/${M}/changes`, {
    changes: paths.slice(i, i + 50).map((p, j) => ({ op: 'create', path: p, content: body(i + j) })),
  });
say(`upload 20 x 50: ${((performance.now() - t0) / 1000).toFixed(1)} s`);
t0 = performance.now();
const tree = await api(t, 'GET', `/mounts/${M}/tree`);
say(`tree (${tree.files.length} files): ${(performance.now() - t0).toFixed(0)} ms`);
const mine = tree.files.filter((f) => f.path.startsWith(DIR));
/** As the plugin: after a 429, wait for `retry_after` and try again. Counts the waits. */
let waits = 0;
const get = async (f) => {
  for (;;) {
    const r = await fetch(`${SERVICE}/mounts/${M}/blob/${f.sha}`, { headers: { authorization: `Bearer ${t}` } });
    if (r.status === 429) {
      waits++;
      const wait = JSON.parse(await r.text()).retry_after ?? 1;
      await new Promise((ok) => setTimeout(ok, wait * 1000));
      continue;
    }
    if (!r.ok) throw new Error(`${r.status} ${await r.text()}`);
    await r.arrayBuffer();
    return;
  }
};
try {
  // As the plugin: groups of up to 100 files (GET /mounts/{id}/blobs).
  t0 = performance.now();
  let got = 0;
  for (let i = 0; i < mine.length; i += 100) {
    const shas = mine.slice(i, i + 100).map((f) => f.sha);
    const r = await fetch(`${SERVICE}/mounts/${M}/blobs?shas=${shas.join(',')}`, {
      headers: { authorization: `Bearer ${t}` },
    });
    if (r.status === 429) {
      await new Promise((ok) => setTimeout(ok, 1000));
      i -= 100;
      continue;
    }
    if (!r.ok) throw new Error(`${r.status} ${await r.text()}`);
    got += decodeBlobBatch(new Uint8Array(await r.arrayBuffer())).size;
  }
  say(`groups of 100: ${((performance.now() - t0) / 1000).toFixed(1)} s for ${got} files in 10 requests`);
  const times = [];
  t0 = performance.now();
  for (const f of mine) {
    const s = performance.now();
    await get(f);
    times.push(performance.now() - s);
  }
  const seq = performance.now() - t0;
  times.sort((a, b) => a - b);
  say(
    `blob GET one at a time: ${(seq / 1000).toFixed(1)} s, median ${times[500].toFixed(1)} ms, p95 ${times[950].toFixed(1)} ms, max ${times[999].toFixed(0)} ms, waits after 429: ${waits}`,
  );
  waits = 0;
  t0 = performance.now();
  let next = 0;
  await Promise.all(
    Array.from({ length: 8 }, async () => {
      while (next < mine.length) await get(mine[next++]);
    }),
  );
  say(`blob GET 8 at a time: ${((performance.now() - t0) / 1000).toFixed(1)} s, waits after 429: ${waits}`);
} finally {
  for (let i = 0; i < mine.length; i += 50)
    await api(t, 'POST', `/mounts/${M}/changes`, {
      changes: mine.slice(i, i + 50).map((f) => ({ op: 'delete', path: f.path, sha: f.sha })),
    });
  say(
    `left in ${DIR}: ${(await api(t, 'GET', `/mounts/${M}/tree`)).files.filter((f) => f.path.startsWith(DIR)).length}`,
  );
}

// Name the file after the fetch interval of the service, which this variable must repeat.
const interval = process.env.FETCH_INTERVAL_MS ?? '0';
writeFileSync(path.join(RESULTS_DIR, `probe-download-interval-${interval}.txt`), `${out.join('\n')}\n`);
