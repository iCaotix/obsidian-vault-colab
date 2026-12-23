// Tests for what the scenarios do not cover, after the Remotely Save protocol tests (X) and the
// mobile size limit (M2), adapted to Vault Collab. A = Alice-A, B = Alice-B (two devices of alice),
// Bob = the recipient of Projects/Trip.
//
//   node scripts/scenarios/extras.mjs            # all
//   node scripts/scenarios/extras.mjs X4 M2      # only these
// Results: scripts/scenarios/results/results-extras.json.
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  createReadStream,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import path from 'node:path';
import { api, branch, login, RESULTS_DIR, ROOT, SERVICE, SERVICE_PORT, sleep, Vault, working } from './lib.mjs';

const only = process.argv.slice(2);
const RESULTS = path.join(RESULTS_DIR, 'results-extras.json');
const results = only.length && existsSync(RESULTS) ? JSON.parse(readFileSync(RESULTS, 'utf8')) : [];
const log = (...x) => console.log(...x);
const MiB = 1024 * 1024;

let A = await Vault.open('Alice-A');
const B = await Vault.open('Alice-B');
const Bob = await Vault.open('Bob');
for (const v of [A, B, Bob]) await v.closeEditors();
const disk = (v, f) => path.join(ROOT, 'vaults', v.name, f);

const aliceToken = await login('alice', 'extras');
const me = await api(aliceToken, 'GET', '/me');
const rootMount = me.vaults.find((x) => x.name === 'Alice').mounts.find((m) => m.kind === 'root').id;

async function sync(v, label = '') {
  const r = await v.sync();
  log(
    `    sync ${v.name}${label ? ` (${label})` : ''}${r.ok ? '' : ' NOT OK'} ${r.ms} ms: wrote ${JSON.stringify(r.written.slice(0, 8))}${r.written.length > 8 ? `… (${r.written.length})` : ''}${r.notices.length ? ` NOTICE ${r.notices.map((n) => n.slice(0, 160)).join(' | ')}` : ''}`,
  );
  return r;
}
async function converge(vs = [A, B]) {
  const out = [];
  for (let i = 0; i < 2; i++) for (const v of vs) out.push(await sync(v));
  const last = await sync(vs[vs.length - 1], 'check');
  return { quiet: [...out, last].every((r) => r.ok) && last.written.length === 0 };
}
/** The deletions of the clean-up must not wait for a question (docs/design/sync.md, Deletions). */
async function clean(vs = [A, B]) {
  const devices = [...new Set([A, ...vs])];
  const limits = await Promise.all(devices.map(async (v) => (await v.settings()).maxDeletions));
  for (const v of devices) await v.setSettings({ maxDeletions: Number.MAX_SAFE_INTEGER });
  try {
    if (await A.exists('X')) await A.remove('X');
    await converge(vs);
    for (const v of vs) if (await v.exists('X')) await v.remove('X');
    await converge(vs);
  } finally {
    for (const [i, v] of devices.entries()) await v.setSettings({ maxDeletions: limits[i] });
  }
}
function writeRandom(file, size) {
  mkdirSync(path.dirname(file), { recursive: true });
  const h = createHash('sha256');
  const fd = openSync(file, 'w');
  for (let done = 0; done < size; ) {
    const n = Math.min(64 * MiB, size - done);
    const buf = randomBytes(n);
    h.update(buf);
    writeSync(fd, buf);
    done += n;
  }
  closeSync(fd);
  return h.digest('hex').slice(0, 12);
}
const hashFile = (file) =>
  existsSync(file)
    ? new Promise((res, rej) => {
        const h = createHash('sha256');
        createReadStream(file)
          .on('data', (d) => h.update(d))
          .on('end', () => res(h.digest('hex').slice(0, 12)))
          .on('error', rej);
      })
    : Promise.resolve(null);
async function waitFor(v, f, ms = 30000) {
  for (let t = 0; t < ms; t += 250) {
    if (await v.exists(f)) return true;
    await sleep(250);
  }
  return false;
}
async function withMemory(v, fn) {
  await v.eval(
    `window.__mem = 0; window.__memTimer = setInterval(() => { __mem = Math.max(__mem, process.memoryUsage().rss); }, 100); return true;`,
  );
  const base = await v.eval('return process.memoryUsage().rss;');
  const r = await fn();
  const peak = await v.eval('clearInterval(window.__memTimer); return window.__mem;');
  return { r, mem: `rss ${Math.round(base / MiB)} → ${Math.round(peak / MiB)} MiB` };
}

async function scenario(id, title, expect, fn) {
  if (only.length && !only.includes(id)) return;
  log(`\n=== ${id}: ${title}`);
  const entry = { id, title, expect };
  try {
    Object.assign(entry, await fn());
  } catch (e) {
    entry.verdict = 'fail';
    entry.observed = `harness error: ${e.message}`;
  }
  log(`--> ${entry.verdict}: ${entry.observed}`);
  const i = results.findIndex((r) => r.id === id);
  if (i >= 0) results[i] = entry;
  else results.push(entry);
  writeFileSync(RESULTS, JSON.stringify(results, null, 2));
}

// --- Service stopped -----------------------------------------------------------

function servicePid() {
  try {
    return (
      execFileSync('lsof', ['-t', `-iTCP:${SERVICE_PORT}`, '-sTCP:LISTEN'], { encoding: 'utf8' })
        .trim()
        .split('\n')[0] || null
    );
  } catch {
    return null;
  }
}
async function startService() {
  const out = openSync(path.join(ROOT, 'service.log'), 'a');
  spawn(path.join(import.meta.dirname, 'service.sh'), [], { detached: true, stdio: ['ignore', out, out] }).unref();
  for (let i = 0; i < 60; i++) {
    try {
      if ((await fetch(`${SERVICE}/healthz`)).ok) return true;
    } catch {}
    await sleep(500);
  }
  throw new Error('service did not start');
}

await scenario(
  'X2',
  'The service is stopped while A edits; then it starts again',
  'The sync tells that the service is not reachable and changes nothing; after the restart the edit arrives on B',
  async () => {
    await A.write('X/X2/before.md', 'before\n');
    await converge();
    const pid = servicePid();
    process.kill(Number(pid), 'SIGTERM');
    for (let i = 0; i < 40 && servicePid(); i++) await sleep(250);
    await A.write('X/X2/offline.md', 'written while the service was down\n');
    await A.write('X/X2/before.md', 'edited offline\n');
    const r1 = await sync(A);
    const filesA = (await A.files('X/X2/')).length;
    await startService();
    await sleep(1000);
    const r2 = await sync(A);
    const _rB = await sync(B);
    const ok =
      (await B.read('X/X2/offline.md')) === 'written while the service was down\n' &&
      (await B.read('X/X2/before.md')) === 'edited offline\n';
    const res = {
      verdict: !r1.ok && filesA === 2 && ok ? 'ok' : 'fail',
      observed: `sync while down: ok=${r1.ok}, notices=${JSON.stringify(r1.notices.map((n) => n.slice(0, 160)))}, status=${JSON.stringify(r1.status)}; local files kept=${filesA === 2}; after restart: A ok=${r2.ok}, B has both edits=${ok}`,
    };
    await clean();
    return res;
  },
);

// --- Large files -----------------------------------------------------------------

await scenario(
  'X3',
  'Files of 24 MiB (below the 25 MiB limit of the service) and 30 MiB (above), with a small note in the same sync',
  'The 24 MiB file arrives intact; the 30 MiB file is skipped with a notice; the note arrives',
  async () => {
    const h24 = writeRandom(disk(A, 'X/X3/big-24.bin'), 24 * MiB);
    writeRandom(disk(A, 'X/X3/big-30.bin'), 30 * MiB);
    await A.write('X/X3/note.md', 'small note\n');
    if (!(await waitFor(A, 'X/X3/big-30.bin'))) throw new Error('not indexed');
    await sleep(1000);
    const up = await withMemory(A, () => sync(A));
    const down = await withMemory(B, () => sync(B));
    const hB = await hashFile(disk(B, 'X/X3/big-24.bin'));
    const res = {
      verdict:
        hB === h24 && !existsSync(disk(B, 'X/X3/big-30.bin')) && (await B.exists('X/X3/note.md')) ? 'ok' : 'fail',
      observed: `upload ${up.r.ms} ms (${up.mem}), notices=${JSON.stringify(up.r.notices.map((n) => n.slice(0, 200)))}; download ${down.r.ms} ms (${down.mem}); 24 MiB intact on B=${hB === h24}; 30 MiB on B=${existsSync(disk(B, 'X/X3/big-30.bin'))}, in working copy=${working.list('alice', 'X/X3/').includes('X/X3/big-30.bin')}; note on B=${await B.exists('X/X3/note.md')}`,
    };
    await clean();
    return res;
  },
);

await scenario(
  'X4',
  'A big new file (24 MiB): the upload is cut off (A reloads), B syncs, then A syncs again',
  'A keeps its file; in the end both have the same, complete file; the upload continues where it stopped',
  async () => {
    const f = 'X/X4/big.bin';
    const h = writeRandom(disk(A, f), 24 * MiB);
    if (!(await waitFor(A, f))) throw new Error('not indexed');
    await sleep(1000);
    const uploads = path.join(ROOT, 'service', 'uploads');
    const sizeInUploads = () => {
      try {
        return readdirSync(uploads).reduce((s, x) => s + statSync(path.join(uploads, x)).size, 0);
      } catch {
        return 0;
      }
    };
    await A.eval(`app.plugins.plugins["vault-collab"].auto.host.sync(); return true;`);
    let seen = 0;
    for (let t = 0; t < 30000; t += 20) {
      seen = sizeInUploads();
      if (seen > 0) break;
      await sleep(20);
    }
    await Promise.race([A.eval('location.reload(); return true;').catch(() => {}), sleep(1000)]);
    A.close();
    await sleep(3000);
    A = await Vault.open('Alice-A');
    await A.ready();
    await A.closeEditors();
    const atCut = sizeInUploads();
    const inWork = working.list('alice', 'X/X4/').includes(f);
    const rB = await sync(B, 'during');
    const hB1 = await hashFile(disk(B, f));
    const rA = await sync(A, 'resume');
    const hA1 = await hashFile(disk(A, f));
    const c = await converge();
    const [hA2, hB2] = [await hashFile(disk(A, f)), await hashFile(disk(B, f))];
    const tag = (x) => (x === null ? 'missing' : x === h ? 'complete' : 'DIFFERENT');
    const res = {
      verdict: !seen ? 'n/a' : hA2 === h && hB2 === h ? 'ok' : 'loss',
      observed: `bytes in uploads/ when cut=${seen}, after the reload=${atCut}; file in working copy before resume=${inWork}; B's sync during: wrote ${JSON.stringify(rB.written)} → B ${tag(hB1)}; A's next sync ok=${rA.ok} → A ${tag(hA1)}; final A=${tag(hA2)}, B=${tag(hB2)}; stable=${c.quiet}`,
    };
    await clean();
    return res;
  },
);

await scenario(
  'M2',
  'Device limit: B sets "Largest file this device syncs" to 1 MiB after a 2 MiB file was synced; then A changes that file and a small note',
  'B skips the large file with a notice and still gets the small note',
  async () => {
    writeRandom(disk(A, 'X/M2/two-mib.bin'), 2 * MiB);
    await A.write('X/M2/small.md', 'v1\n');
    await waitFor(A, 'X/M2/two-mib.bin');
    await sleep(800);
    await converge();
    await B.setSettings({ maxFileMib: 1 });
    writeRandom(disk(A, 'X/M2/two-mib.bin'), 2 * MiB + 5);
    await A.write('X/M2/small.md', 'v2\n');
    await sleep(1500);
    await sync(A);
    const rB = await sync(B);
    const small = await B.read('X/M2/small.md');
    const rB2 = await sync(B);
    await B.setSettings({ maxFileMib: null });
    const rB3 = await sync(B);
    const same = (await hashFile(disk(A, 'X/M2/two-mib.bin'))) === (await hashFile(disk(B, 'X/M2/two-mib.bin')));
    const res = {
      verdict: rB.ok && small === 'v2\n' ? 'ok' : 'fail',
      observed: `B's sync with the limit: ok=${rB.ok}, notices=${JSON.stringify(rB.notices.map((n) => n.slice(0, 200)))}; small note on B=${JSON.stringify(small)}; next sync ok=${rB2.ok}; after the limit is removed: ok=${rB3.ok}, large file the same as on A=${same}`,
    };
    await clean();
    return res;
  },
);

// --- Conflict copies -----------------------------------------------------------------

await scenario(
  'X10',
  'Two conflicts in the same note on the same day, both by alice (copy names)',
  'Each conflict keeps its text in its own copy',
  async () => {
    const f = 'X/X10/note.md';
    await A.write(f, 'base\n');
    await converge();
    const round = async (n) => {
      await sleep(1100);
      await A.write(f, `A round ${n}\n`);
      await B.write(f, `B round ${n}\n`);
      await sleep(1100);
      await sync(A);
      await sync(B);
      await converge();
    };
    await round(1);
    await round(2);
    const files = await B.files('X/X10/');
    const texts = [];
    for (const x of files) texts.push(await B.read(x));
    const kept = ['A round 2', 'B round 1', 'B round 2'].map((t) => texts.some((x) => x?.includes(t)));
    const res = {
      verdict: kept.every(Boolean) ? 'ok' : 'loss',
      observed: `files=${JSON.stringify(files)}; texts=${JSON.stringify(texts)}; kept (A round 2, B round 1, B round 2)=${JSON.stringify(kept)}`,
    };
    await clean();
    return res;
  },
);

await scenario(
  'X13',
  'A conflict, B removes the copy (as Show conflicts does), then a second conflict in the same note on the same day',
  'B gets a notice for each of the two conflict copies',
  async () => {
    const f = 'X/X13/note.md';
    await A.write(f, 'base\n');
    await converge();
    const round = async (n) => {
      await sleep(1100);
      await A.write(f, `A round ${n}\n`);
      await B.write(f, `B round ${n}\n`);
      await sleep(1100);
      await sync(A);
      const r = await sync(B);
      await converge();
      return { copies: (await B.files('X/X13/')).filter((x) => x.includes('(conflict')), notices: r.notices };
    };
    const one = await round(1);
    for (const copy of one.copies) await B.remove(copy);
    await converge();
    const two = await round(2);
    const sameName = JSON.stringify(one.copies) === JSON.stringify(two.copies);
    const res = {
      verdict: one.notices.length > 0 && two.notices.length > 0 ? 'ok' : 'surprise',
      observed: `round 1: copies=${JSON.stringify(one.copies)}, notices on B=${one.notices.length}; round 2: copies=${JSON.stringify(two.copies)} (same name=${sameName}), notices on B=${two.notices.length}`,
    };
    await clean();
    return res;
  },
);

// --- Read-only share (the server refuses a change) --------------------------------------

await scenario(
  'X8',
  'Alice sets the share to read-only; Bob edits and deletes in Trip/; then it is editable again',
  "Bob is told that nothing is uploaded; Alice's files do not change; Bob's edits are not lost",
  async () => {
    const share =
      me.shares_owned.find((s) => s.path.replace(/\/$/, '') === 'Projects/Trip') ??
      (await api(aliceToken, 'GET', '/me')).shares_owned[0];
    await Bob.write('Trip/X8.md', 'base\n');
    await converge([A, Bob]);
    await api(aliceToken, 'PATCH', `/shares/${share.id}`, { mode: 'ro' });
    await Bob.write('Trip/X8.md', 'edited by Bob while read-only\n');
    await Bob.write('Trip/X8-new.md', 'new while read-only\n');
    const r1 = await sync(Bob);
    await sync(A);
    const aliceSees = await A.read('Projects/Trip/X8.md');
    const bobKeeps = await Bob.read('Trip/X8.md');
    await api(aliceToken, 'PATCH', `/shares/${share.id}`, { mode: 'rw' });
    const r2 = await sync(Bob);
    await sync(A);
    const after = { aliceX8: await A.read('Projects/Trip/X8.md'), aliceNew: await A.exists('Projects/Trip/X8-new.md') };
    const res = {
      verdict: aliceSees === 'base\n' && bobKeeps?.includes('read-only') && r1.notices.length ? 'ok' : 'surprise',
      observed: `Bob's sync while read-only: ok=${r1.ok}, notices=${JSON.stringify(r1.notices.map((n) => n.slice(0, 200)))}; Alice sees=${JSON.stringify(aliceSees)}; Bob keeps=${JSON.stringify(bobKeeps)}; after "can edit" again: Bob's sync wrote ${JSON.stringify(r2.written)}, Alice has ${JSON.stringify(after)}`,
    };
    for (const f of ['Projects/Trip/X8.md', 'Projects/Trip/X8-new.md']) if (await A.exists(f)) await A.remove(f);
    await converge([A, Bob]);
    for (const f of ['Trip/X8.md', 'Trip/X8-new.md']) if (await Bob.exists(f)) await Bob.remove(f);
    await converge([A, Bob]);
    return res;
  },
);

// --- Save: one commit with the authors ------------------------------------------------------

await scenario(
  'X12',
  'Alice (device A) and Bob (in the share) edit, then Alice saves',
  'One commit with Alice as the author and Bob as co-author; only saved changes are on the branch',
  async () => {
    const before = branch.list('alice', 'Projects/Trip/').includes('Projects/Trip/X12.md');
    await A.write('Projects/Trip/X12.md', 'line from Alice\n');
    await converge([A, Bob]);
    await Bob.write('Trip/X12.md', 'line from Alice\nline from Bob\n');
    await converge([A, Bob]);
    const onBranchBefore = branch.list('alice', 'Projects/Trip/').includes('Projects/Trip/X12.md');
    const s = await api(aliceToken, 'POST', `/mounts/${rootMount}/save`, {});
    const msg = execFileSync(
      'git',
      ['--git-dir', path.join(ROOT, 'remotes/alice.git'), 'log', '-1', '--format=%an <%ae>|%cn|%s|%b', 'main'],
      { encoding: 'utf8' },
    ).trim();
    const res = {
      verdict: !before && !onBranchBefore && /Co-authored-by: Bob/i.test(msg) ? 'ok' : 'surprise',
      observed: `on the branch before the save=${onBranchBefore}; save=${JSON.stringify(s)}; last commit=${JSON.stringify(msg)}`,
    };
    await A.remove('Projects/Trip/X12.md');
    await converge([A, Bob]);
    return res;
  },
);

// --- Speed with 1,000 notes -------------------------------------------------------------

await scenario(
  'X7',
  '1,000 notes in 20 folders: first upload, first download, sync without changes, one change',
  'Comparable with the other backends',
  async () => {
    for (let d = 0; d < 20; d++) {
      mkdirSync(disk(A, `X/X7/F${d}`), { recursive: true });
      for (let i = 0; i < 50; i++)
        writeFileSync(disk(A, `X/X7/F${d}/note ${i}.md`), `# Note ${d}-${i}\n\n${'text '.repeat(100)}\n`);
    }
    let n = 0;
    for (let t = 0; t < 120 && n < 1000; t++) {
      n = (await A.files('X/X7/')).length;
      if (n < 1000) await sleep(500);
    }
    await sleep(1000);
    const up = await sync(A, 'first upload');
    const down = await sync(B, 'first download');
    const idle = await sync(A, 'no change');
    const idleB = await sync(B, 'no change');
    await A.write('X/X7/F3/note 7.md', 'changed\n');
    const one = await sync(A, 'one change');
    const nB = (await B.files('X/X7/')).length;
    const res = {
      verdict: nB === 1000 ? 'ok' : 'fail',
      observed: `indexed on A=${n}; first upload ${(up.ms / 1000).toFixed(1)} s (ok=${up.ok}), first download ${(down.ms / 1000).toFixed(1)} s (B has ${nB}); no change: A ${(idle.ms / 1000).toFixed(1)} s, B ${(idleB.ms / 1000).toFixed(1)} s; one change ${(one.ms / 1000).toFixed(1)} s`,
    };
    await clean();
    return res;
  },
);

for (const v of [A, B, Bob]) v.close();
log('\n=== Summary');
for (const r of results) log(`${r.id.padEnd(4)} ${String(r.verdict).padEnd(9)} ${r.title}`);
