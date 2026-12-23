// The two-device scenarios of the Remotely Save tests (P, C, R), run against Vault Colab.
//
//   MODE=device node scripts/scenarios/scenarios.mjs   # A = Alice-A, B = Alice-B: two devices of alice, same vault
//   MODE=share  node scripts/scenarios/scenarios.mjs   # A = Alice-A in Projects/Trip, B = Bob in Trip (the share)
//   MODE=device node scripts/scenarios/scenarios.mjs C1 R7   # only these
//
// Automatic sync is off on all devices: the harness starts each sync, so the order is exact.
// "Remote" is the working copy on the service (refs/vault-colab/work in its clone). "Another tool"
// is a different Git client that pushes to the branch. Results: scripts/scenarios/results/results-<mode>.json.

import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { api, login, pushFromOtherClient, RESULTS_DIR, ROOT, sha, sleep, Vault, working } from './lib.mjs';

const MODE = process.env.MODE ?? 'device';
const CFG = {
  device: { a: 'Alice-A', b: 'Alice-B', baseA: '', baseB: '', remote: '' },
  share: { a: 'Alice-A', b: 'Bob', baseA: 'Projects/Trip/', baseB: 'Trip/', remote: 'Projects/Trip/' },
}[MODE];
const only = process.argv.slice(2);
const RESULTS = path.join(RESULTS_DIR, `results-${MODE}.json`);
const results = only.length && existsSync(RESULTS) ? JSON.parse(readFileSync(RESULTS, 'utf8')) : [];
const log = (...x) => console.log(...x);
const tick = () => sleep(1100);

/** A vault seen from the folder that this mode syncs: all paths are relative to it. */
function view(v, base) {
  const p = (x) => base + x;
  return {
    v,
    name: v.name,
    base,
    write: (f, c, o) => v.write(p(f), c, o),
    read: (f) => v.read(p(f)),
    readRaw: (f) => v.readRaw(p(f)),
    stat: (f) => v.stat(p(f)),
    exists: (f) => v.exists(p(f)),
    remove: (f) => v.remove(p(f)),
    rename: (a, b) => v.rename(p(a), p(b)),
    mkdir: (d) => v.mkdir(p(d)),
    tree: async (prefix = '') => (await v.tree(p(prefix))).map((x) => x.slice(base.length)),
    files: async (prefix = '') => (await v.files(p(prefix))).map((x) => x.slice(base.length)),
    disk: (f) => path.join(ROOT, 'vaults', v.name, p(f)),
    sync: () => v.sync(),
  };
}

let A = view(await Vault.open(CFG.a), CFG.baseA);
const B = view(await Vault.open(CFG.b), CFG.baseB);
for (const x of [A, B]) await x.v.closeEditors();
const emptyTrash = (x) =>
  x.v.eval(`if (await app.vault.adapter.exists('.trash')) await app.vault.adapter.rmdir('.trash', true); return true;`);
const trashed = (x, names) =>
  x.v.eval(
    `const l = (await app.vault.adapter.exists('.trash')) ? await app.vault.adapter.list('.trash') : { files: [] };
		 return args.names.filter((n) => l.files.includes('.trash/' + n)).length;`,
    { names },
  );

const remote = {
  list: (prefix = '') => working.list('alice', CFG.remote + prefix).map((x) => x.slice(CFG.remote.length)),
  cat: (f) => working.cat('alice', CFG.remote + f)?.toString('utf8') ?? null,
};

// Alice's root mount: saves and reverts go through it in both modes.
const aliceToken = await login('alice', 'scenarios');
const rootMount = (await api(aliceToken, 'GET', '/me')).vaults
  .find((x) => x.name === 'Alice')
  .mounts.find((m) => m.kind === 'root').id;
const save = () => api(aliceToken, 'POST', `/mounts/${rootMount}/save`, {});
const revert = (paths) =>
  api(aliceToken, 'POST', `/mounts/${rootMount}/revert`, { paths: paths.map((x) => CFG.remote + x) });
const unsaved = async () => (await api(aliceToken, 'GET', `/mounts/${rootMount}/unsaved`)).files ?? [];
const other = (msg, fn) => pushFromOtherClient('alice', msg, (dir) => fn((f) => path.join(dir, CFG.remote + f), dir));

const gitIn = (dir, ...a) => execFileSync('git', ['-C', dir, ...a]);
const conflicts = async (v, folder) => (await v.files(folder)).filter((x) => x.includes('(conflict '));

async function sync(v, label = '') {
  const r = await v.sync();
  const extra = r.notices.filter((n) => n.trim()).map((n) => n.slice(0, 160));
  log(
    `    sync ${v.name}${label ? ` (${label})` : ''}${r.ok ? '' : ' NOT OK'} ${r.ms} ms: wrote ${JSON.stringify(r.written)}${extra.length ? ` NOTICE ${extra.join(' | ')}` : ''}${r.error ? ` ERROR ${r.error.slice(0, 200)}` : ''}`,
  );
  return r;
}

/** A, B, A, then B again; the last one must write nothing. */
async function converge() {
  const out = [await sync(A), await sync(B), await sync(A)];
  const last = await sync(B, 'check');
  return { runs: out, quiet: [...out, last].every((r) => r.ok) && last.written.length === 0 };
}

async function contents(f) {
  return { A: await A.read(f), B: await B.read(f), remote: remote.cat(f) };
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

// ---------------------------------------------------------------------------
if (!only.length || only.includes('SETUP')) {
  log(`=== SETUP (${MODE}): remove T/, then filler notes`);
  // These deletions must not wait for a question (docs/design/sync.md, Deletions).
  const limits = [];
  for (const x of [A, B]) {
    limits.push((await x.v.settings()).maxDeletions);
    await x.v.setSettings({ maxDeletions: Number.MAX_SAFE_INTEGER, heldDeletions: null });
    if (await x.exists('T')) await x.remove('T');
  }
  if (!(await A.exists('Filler')))
    for (let i = 1; i <= 40; i++)
      await A.write(`Filler/Note ${String(i).padStart(2, '0')}.md`, `# Filler ${i}\n\n${'lorem ipsum '.repeat(i)}\n`);
  log('    converged:', (await converge()).quiet);
  for (const [i, x] of [A, B].entries()) await x.v.setSettings({ maxDeletions: limits[i] });
}

// --- Propagation -----------------------------------------------------------

await scenario('P1', 'Create a note on A', 'B gets the same content; extra syncs change nothing', async () => {
  await A.write('T/P1/new.md', 'created on A\n');
  const c = await converge();
  const x = await contents('T/P1/new.md');
  return {
    verdict: x.A === x.B && x.B === x.remote && c.quiet ? 'ok' : 'fail',
    observed: `B=${JSON.stringify(x.B)}, stable=${c.quiet}`,
  };
});

await scenario('P2', 'Unusual file names', 'Every name arrives on B unchanged, no duplicates', async () => {
  const names = [
    'a+b plus.md',
    '100% sicher.md',
    'hash #tag.md',
    'emoji 🎉 party.md',
    '[brackets] (paren) {curly}.md',
    "it's & semi;colon=eq,comma.md",
    'tilde~dollar$ at@.md',
    `${'long name '.repeat(20).trim()}.md`,
    'Grüße aus Köln – ß.md',
    '日本語のノート.md',
  ];
  for (const n of names) await A.write(`T/P2/${n}`, `content of ${n}\n`);
  const c = await converge();
  const missing = [];
  const wrong = [];
  for (const n of names) {
    const x = await contents(`T/P2/${n}`);
    if (x.B === null) missing.push(n);
    else if (x.B !== `content of ${n}\n` || x.remote !== x.B) wrong.push(n);
  }
  const extra = (await B.files('T/P2/')).filter((p) => !names.includes(p.slice('T/P2/'.length)));
  return {
    verdict: !missing.length && !wrong.length && !extra.length && c.quiet ? 'ok' : 'fail',
    observed: `missing=${JSON.stringify(missing)} wrong=${JSON.stringify(wrong)} extra=${JSON.stringify(extra)} stable=${c.quiet}`,
  };
});

await scenario('P3', 'Edit on A, then edit on B', 'Each edit arrives on the other side; no ping-pong', async () => {
  await A.write('T/P3/note.md', 'v1\n');
  await converge();
  await tick();
  await A.write('T/P3/note.md', 'v2 from A\n');
  await converge();
  const afterA = await B.read('T/P3/note.md');
  await tick();
  await B.write('T/P3/note.md', 'v3 from B\n');
  const c = await converge();
  const x = await contents('T/P3/note.md');
  return {
    verdict: afterA === 'v2 from A\n' && x.A === 'v3 from B\n' && x.remote === x.A && c.quiet ? 'ok' : 'fail',
    observed: `B after A edit=${JSON.stringify(afterA)}; A after B edit=${JSON.stringify(x.A)}; stable=${c.quiet}`,
  };
});

await scenario('P4', 'Delete on A', 'Removed on B and in the working copy; recoverable', async () => {
  await A.write('T/P4/doomed.md', 'delete me\n');
  await converge();
  await A.remove('T/P4/doomed.md');
  const c = await converge();
  const goneB = !(await B.exists('T/P4/doomed.md'));
  const goneR = !remote.list('T/P4').length;
  const listed = (await unsaved()).find((u) => u.path === `${CFG.remote}T/P4/doomed.md`);
  return {
    verdict: goneB && goneR && c.quiet ? 'ok' : 'fail',
    observed: `gone on B=${goneB}, gone in working copy=${goneR}, listed as unsaved deletion (can be reverted)=${listed?.change ?? 'no'}; stable=${c.quiet}`,
  };
});

await scenario('P5', 'Rename a note on A', 'B has only the new name, with the same content', async () => {
  await A.write('T/P5/old name.md', 'renamed content\n');
  await converge();
  await A.rename('T/P5/old name.md', 'T/P5/new name.md');
  const c = await converge();
  const tree = await B.files('T/P5/');
  const ok =
    JSON.stringify(tree) === JSON.stringify(['T/P5/new name.md']) &&
    (await B.read('T/P5/new name.md')) === 'renamed content\n';
  return {
    verdict: ok ? 'ok' : 'fail',
    observed: `B files=${JSON.stringify(tree)}, working copy=${JSON.stringify(remote.list('T/P5'))}, stable=${c.quiet}`,
  };
});

await scenario(
  'P6',
  'Rename a folder with notes on A',
  'B has the folder under the new name, old folder gone',
  async () => {
    for (const n of ['one', 'two', 'sub/three']) await A.write(`T/P6/Old Folder/${n}.md`, `${n}\n`);
    await converge();
    await A.rename('T/P6/Old Folder', 'T/P6/New Folder');
    const c = await converge();
    const tree = await B.tree('T/P6/');
    const ok = !tree.some((p) => p.includes('Old Folder')) && tree.includes('T/P6/New Folder/sub/three.md');
    return {
      verdict: ok ? 'ok' : 'fail',
      observed: `B tree=${JSON.stringify(tree)}, working copy=${JSON.stringify(remote.list('T/P6'))}, stable=${c.quiet}`,
    };
  },
);

await scenario(
  'P7',
  'Change only the case of a name on A (macOS file system ignores case)',
  'B shows note.md renamed to Note.md, content kept',
  async () => {
    await A.write('T/P7/note.md', 'case content\n');
    await converge();
    await A.rename('T/P7/note.md', 'T/P7/Note.md');
    const c = await converge();
    const tree = await B.files('T/P7/');
    const content = (await B.read('T/P7/Note.md')) ?? (await B.read('T/P7/note.md'));
    const ok =
      JSON.stringify(tree) === '["T/P7/Note.md"]' &&
      content === 'case content\n' &&
      JSON.stringify(remote.list('T/P7')) === '["T/P7/Note.md"]';
    return {
      verdict: ok ? 'ok' : 'fail',
      observed: `B files=${JSON.stringify(tree)}, B content=${JSON.stringify(content)}, working copy=${JSON.stringify(remote.list('T/P7'))}, stable=${c.quiet}`,
    };
  },
);

await scenario(
  'P8',
  'Empty folders',
  'An empty folder made on A shows on B; a folder emptied on A goes away on B',
  async () => {
    await A.mkdir('T/P8/empty');
    await A.write('T/P8/full/x.md', 'x\n');
    await converge();
    const emptyOnB = await B.exists('T/P8/empty');
    await A.remove('T/P8/full/x.md');
    const c = await converge();
    const fullOnA = await A.exists('T/P8/full');
    const fullOnB = await B.exists('T/P8/full');
    return {
      verdict: emptyOnB && !fullOnB ? 'ok' : 'surprise',
      observed: `new empty folder on B=${emptyOnB}; emptied folder still on A=${fullOnA}, on B=${fullOnB}; stable=${c.quiet}`,
    };
  },
);

await scenario(
  'P9',
  'Large binary file (12 MiB, in pieces), then change it',
  'Identical bytes on B, both times',
  async () => {
    mkdirSync(A.disk('T/P9'), { recursive: true });
    const big1 = randomBytes(12 * 1024 * 1024);
    writeFileSync(A.disk('T/P9/big.bin'), big1);
    for (let i = 0; i < 50 && !(await A.exists('T/P9/big.bin')); i++) await sleep(200);
    await sleep(500);
    await converge();
    const h1 = existsSync(B.disk('T/P9/big.bin')) ? sha(readFileSync(B.disk('T/P9/big.bin'))) : null;
    await tick();
    const big2 = randomBytes(12 * 1024 * 1024 + 7);
    writeFileSync(A.disk('T/P9/big.bin'), big2);
    await sleep(1500);
    const c = await converge();
    const h2 = existsSync(B.disk('T/P9/big.bin')) ? sha(readFileSync(B.disk('T/P9/big.bin'))) : null;
    return {
      verdict: h1 === sha(big1) && h2 === sha(big2) ? 'ok' : 'fail',
      observed: `first copy equal=${h1 === sha(big1)}, changed copy equal=${h2 === sha(big2)}, stable=${c.quiet}`,
    };
  },
);

await scenario(
  'P10',
  'Name in decomposed Unicode (NFD), made outside Obsidian',
  'One file on B, no duplicate in NFC and NFD',
  async () => {
    mkdirSync(A.disk('T/P10'), { recursive: true });
    writeFileSync(A.disk(`T/P10/${'Café NFD.md'.normalize('NFD')}`), 'decomposed\n');
    await sleep(1500);
    const c1 = await converge();
    const c2 = await converge();
    const keys = remote.list('T/P10');
    const tree = await B.files('T/P10/');
    return {
      verdict: keys.length === 1 && tree.length === 1 && c2.quiet ? 'ok' : 'surprise',
      observed: `working copy=${JSON.stringify(keys.map((k) => [k, k === k.normalize('NFC') ? 'NFC' : 'NFD']))}, B files=${JSON.stringify(tree)}, stable=${c1.quiet && c2.quiet}`,
    };
  },
);

// --- Conflicts --------------------------------------------------------------

async function bothKept(folder, _file, textA, textB) {
  const all = [...(await A.files(folder)), ...(await B.files(folder))];
  const texts = [];
  for (const f of new Set(all)) texts.push((await A.read(f)) ?? '', (await B.read(f)) ?? '');
  return {
    a: texts.some((t) => t.includes(textA)),
    b: texts.some((t) => t.includes(textB)),
    files: [...new Set(await B.files(folder))],
  };
}

await scenario(
  'C1',
  'Both edit the same line of a note. B edits later, but A syncs first',
  'No text is lost: a merge or a conflict copy on both devices',
  async () => {
    await A.write('T/C1/note.md', 'base\n');
    await converge();
    await tick();
    await A.write('T/C1/note.md', 'edit from A (older)\n');
    await tick();
    await B.write('T/C1/note.md', 'edit from B (newer)\n');
    await tick();
    await sync(A);
    const rB = await sync(B);
    const c = await converge();
    const k = await bothKept('T/C1/', 'note.md', 'edit from A', 'edit from B');
    const x = await contents('T/C1/note.md');
    return {
      verdict: k.a && k.b && c.quiet ? 'ok' : 'loss',
      observed: `B wrote ${JSON.stringify(rB.written)}; note.md now=${JSON.stringify(x.A)} (same on B=${x.A === x.B}); files on B=${JSON.stringify(k.files)}; A's text kept=${k.a}, B's text kept=${k.b}; notices on B=${JSON.stringify(rB.notices)}; stable=${c.quiet}`,
    };
  },
);

await scenario('C2', 'Both edit the same line. B edits later and syncs first', 'No text is lost', async () => {
  await A.write('T/C2/note.md', 'base\n');
  await converge();
  await tick();
  await A.write('T/C2/note.md', 'edit from A (older)\n');
  await tick();
  await B.write('T/C2/note.md', 'edit from B (newer)\n');
  await tick();
  await sync(B);
  const rA = await sync(A);
  const c = await converge();
  const k = await bothKept('T/C2/', 'note.md', 'edit from A', 'edit from B');
  return {
    verdict: k.a && k.b && c.quiet ? 'ok' : 'loss',
    observed: `A wrote ${JSON.stringify(rA.written)}; files on B=${JSON.stringify(k.files)}; A's text kept=${k.a}, B's text kept=${k.b}; stable=${c.quiet}`,
  };
});

await scenario(
  'C3',
  'Both edit different lines of one note (replaces the S3-only "accurate MTime" test)',
  'The two edits merge, without a conflict copy',
  async () => {
    await A.write('T/C3/note.md', 'line 1\nline 2\nline 3\nline 4\n');
    await converge();
    await tick();
    await A.write('T/C3/note.md', 'line 1 from A\nline 2\nline 3\nline 4\n');
    await B.write('T/C3/note.md', 'line 1\nline 2\nline 3\nline 4 from B\n');
    await tick();
    await sync(A);
    await sync(B);
    const c = await converge();
    const x = await contents('T/C3/note.md');
    const copies = await conflicts(B, 'T/C3/');
    return {
      verdict:
        x.A === 'line 1 from A\nline 2\nline 3\nline 4 from B\n' && x.B === x.A && !copies.length ? 'ok' : 'fail',
      observed: `A=${JSON.stringify(x.A)} same on B=${x.A === x.B}; conflict copies=${JSON.stringify(copies)}; stable=${c.quiet}`,
    };
  },
);

await scenario(
  'C4',
  'A edits a note, B deletes it, then both sync (A first)',
  "The edit wins: the note comes back on B with A's text",
  async () => {
    await A.write('T/C4/note.md', 'base\n');
    await converge();
    await tick();
    await A.write('T/C4/note.md', 'edited on A\n');
    await B.remove('T/C4/note.md');
    await tick();
    const c = await converge();
    const x = await contents('T/C4/note.md');
    return {
      verdict: x.A === 'edited on A\n' && x.B === x.A ? 'ok' : 'loss',
      observed: `A=${JSON.stringify(x.A)} B=${JSON.stringify(x.B)} remote=${JSON.stringify(x.remote)}; stable=${c.quiet}`,
    };
  },
);

await scenario(
  'C5',
  'A deletes a note, B edits it, then both sync (A first)',
  "The edit wins: the note comes back on A with B's text",
  async () => {
    await A.write('T/C5/note.md', 'base\n');
    await converge();
    await tick();
    await A.remove('T/C5/note.md');
    await B.write('T/C5/note.md', 'edited on B\n');
    await tick();
    const c = await converge();
    const x = await contents('T/C5/note.md');
    return {
      verdict: x.B === 'edited on B\n' && x.A === x.B ? 'ok' : 'loss',
      observed: `A=${JSON.stringify(x.A)} B=${JSON.stringify(x.B)} remote=${JSON.stringify(x.remote)}; stable=${c.quiet}`,
    };
  },
);

await scenario(
  'C6',
  'Both create a new note with the same name and different text',
  'Both texts kept (merge or conflict copy)',
  async () => {
    await A.write('T/C6/same.md', 'created on A first\n');
    await tick();
    await B.write('T/C6/same.md', 'created on B later\n');
    await tick();
    const c = await converge();
    const k = await bothKept('T/C6/', 'same.md', 'created on A', 'created on B');
    return {
      verdict: k.a && k.b ? 'ok' : 'loss',
      observed: `files on B=${JSON.stringify(k.files)}; same.md=${JSON.stringify(await B.read('T/C6/same.md'))}; A's text kept=${k.a}, B's text kept=${k.b}; stable=${c.quiet}`,
    };
  },
);

await scenario(
  'C7',
  'Same-size edits on both devices, synced at the same moment (3 tries)',
  'After more syncs, both devices have the same files and no text is lost',
  async () => {
    const tries = [];
    for (let i = 1; i <= 3; i++) {
      const f = `T/C7/race-${i}.md`;
      await A.write(f, 'Value: 0000\n');
      await converge();
      await tick();
      await A.write(f, 'Value: AAAA\n');
      await B.write(f, 'Value: BBBB\n');
      await tick();
      await Promise.all([A.sync(), B.sync()]);
      await converge();
      await converge();
      const x = await contents(f);
      const copies = (await B.files('T/C7/')).filter((p) => p.includes(`race-${i} (conflict`));
      const k = await bothKept('T/C7/', f, 'AAAA', 'BBBB');
      tries.push({ try: i, A: x.A?.trim(), B: x.B?.trim(), copies: copies.length, bothKept: k.a && k.b });
    }
    const bad = tries.filter((t) => t.A !== t.B || !t.bothKept).length;
    return {
      verdict: bad ? 'loss' : 'ok',
      observed: `diverged or lost in ${bad} of 3 tries: ${JSON.stringify(tries)}`,
    };
  },
);

await scenario(
  'C7b',
  'Control for C7: edits of different size, synced at the same moment',
  'After more syncs, both devices have the same text, nothing lost',
  async () => {
    const f = 'T/C7b/race.md';
    await A.write(f, 'Value: 0000\n');
    await converge();
    await tick();
    await A.write(f, 'Value: AAAA from A\n');
    await B.write(f, 'Value: BB\n');
    await tick();
    await Promise.all([A.sync(), B.sync()]);
    await converge();
    const x = await contents(f);
    const k = await bothKept('T/C7b/', f, 'AAAA from A', 'Value: BB');
    return {
      verdict: x.A === x.B && k.a && k.b ? 'ok' : 'loss',
      observed: `A=${JSON.stringify(x.A)} B=${JSON.stringify(x.B)}; files=${JSON.stringify(k.files)}; both kept=${k.a && k.b}`,
    };
  },
);

// --- Lost state, outside changes, re-download --------------------------------

await scenario(
  'R1',
  'B loses its sync state (plugin reinstalled, state/ deleted); meanwhile A deletes and edits notes',
  'Deleted notes stay deleted; edits from A arrive on B',
  async () => {
    await A.write('T/R1/deleted-on-A.md', 'should stay deleted\n');
    await A.write('T/R1/edited-on-A.md', 'old\n');
    await B.write('T/R1/written-by-B.md', 'from B\n');
    await converge();
    await tick();
    const cleared = await B.v.clearState();
    await B.v.reloadPlugin();
    await A.remove('T/R1/deleted-on-A.md');
    await A.write('T/R1/edited-on-A.md', 'new from A\n');
    await sync(A);
    await tick();
    const rB = await sync(B);
    await converge();
    const back = await A.exists('T/R1/deleted-on-A.md');
    const edited = await B.read('T/R1/edited-on-A.md');
    const copies = await conflicts(B, 'T/R1/');
    const elsewhere = rB.written.filter((p) => !p.startsWith(`${B.base}T/R1/`));
    return {
      verdict: !back && edited === 'new from A\n' ? 'ok' : 'loss',
      observed: `state files cleared=${cleared}; B wrote ${JSON.stringify(rB.written.filter((p) => p.includes('T/R1')))}; deleted note back on A=${back}; edited note on B=${JSON.stringify(edited)}; conflict copies=${JSON.stringify(copies)}; other files written=${elsewhere.length}; notices=${JSON.stringify(rB.notices)}`,
    };
  },
);

await scenario(
  'R2',
  'A loses its sync state (A uploaded most files itself)',
  'Nothing changes: the files are the same on both sides',
  async () => {
    const copiesBefore = (await A.files('')).filter((p) => p.includes('(conflict '));
    const cleared = await A.v.clearState();
    await A.v.reloadPlugin();
    const r = await sync(A);
    const copies = (await A.files('')).filter((p) => p.includes('(conflict ') && !copiesBefore.includes(p));
    const c = await converge();
    return {
      verdict: r.ok && r.written.length === 0 && !copies.length ? 'ok' : 'surprise',
      observed: `state files cleared=${cleared}; first sync ok=${r.ok}, wrote ${r.written.length} (${JSON.stringify(r.written.slice(0, 5))}); new conflict copies=${copies.length}; notices=${JSON.stringify(r.notices)}; stable after=${c.quiet}`,
    };
  },
);

await scenario(
  'R3',
  'Two notes are deleted in the repo by another Git client (after a save)',
  'The notes are uploaded again (the devices still have them), or at least kept',
  async () => {
    await A.write('T/R3/one.md', 'one\n');
    await A.write('T/R3/two.md', 'two\n');
    await converge();
    const saved = await save();
    other('delete two notes', (_p, dir) =>
      gitIn(dir, 'rm', '-q', `${CFG.remote}T/R3/one.md`, `${CFG.remote}T/R3/two.md`),
    );
    const rA = await sync(A);
    const c = await converge();
    const onA = [await A.exists('T/R3/one.md'), await A.exists('T/R3/two.md')];
    const onB = [await B.exists('T/R3/one.md'), await B.exists('T/R3/two.md')];
    return {
      verdict: onA.every(Boolean) && onB.every(Boolean) ? 'ok' : 'surprise',
      observed: `saved=${saved.saved}; A wrote ${JSON.stringify(rA.written)}; still on A=${onA}, on B=${onB}; the notes are in the Git history (commit before the push); stable=${c.quiet}`,
    };
  },
);

await scenario(
  'R4',
  'A note is changed in the repo by another Git client (after a save)',
  'Both devices get the new text',
  async () => {
    await A.write('T/R4/note.md', 'original\n');
    await converge();
    await save();
    other('change a note', (p) => writeFileSync(p('T/R4/note.md'), 'changed by another client\n'));
    const c = await converge();
    const x = await contents('T/R4/note.md');
    return {
      verdict: x.A === 'changed by another client\n' && x.B === x.A ? 'ok' : 'fail',
      observed: `A=${JSON.stringify(x.A)} B=${JSON.stringify(x.B)} stable=${c.quiet}`,
    };
  },
);

await scenario(
  'R5',
  'More than half of all notes change on A in one sync',
  'All changes arrive on B; nothing is lost (Vault Colab has no change protection)',
  async () => {
    const files = await A.files('');
    const changed = files.filter((f) => f.startsWith('Filler/')).slice(0, Math.ceil(files.length * 0.55));
    await tick();
    for (const f of changed) await A.write(f, `${(await A.read(f)) ?? ''}\nmass edit\n`);
    const r = await sync(A);
    const rB = await sync(B);
    const c = await converge();
    let onB = 0;
    for (const f of changed) if ((await B.read(f))?.includes('mass edit')) onB++;
    return {
      verdict: r.ok && onB === changed.length ? 'ok' : 'fail',
      observed: `changed ${changed.length} of ${files.length} files; A ok=${r.ok} (${r.ms} ms); B ok=${rB.ok}, B has ${onB}/${changed.length}; notices=${JSON.stringify([...r.notices, ...rB.notices])}; stable=${c.quiet}`,
    };
  },
);

await scenario(
  'R6',
  'The sync is cut off: A reloads in the middle of an upload of 30 notes and 20 MiB',
  'The next sync finishes the work; B gets all files intact',
  async () => {
    mkdirSync(A.disk('T/R6'), { recursive: true });
    const big = randomBytes(20 * 1024 * 1024);
    writeFileSync(A.disk('T/R6/big.bin'), big);
    for (let i = 1; i <= 30; i++) writeFileSync(A.disk(`T/R6/n${i}.md`), `note ${i}\n`);
    for (let i = 0; i < 50 && !(await A.exists('T/R6/n30.md')); i++) await sleep(200);
    await sleep(800);
    await A.v.eval(`app.plugins.plugins["vault-colab"].auto.host.sync(); return true;`);
    await sleep(700);
    const partial = remote.list('T/R6').length;
    await Promise.race([A.v.eval('location.reload(); return true;').catch(() => {}), sleep(1000)]);
    A.v.close();
    await sleep(3000);
    const v = await Vault.open(CFG.a);
    await v.ready();
    await v.closeEditors();
    A = view(v, CFG.baseA);
    await sleep(1500);
    const r = await sync(A);
    const c = await converge();
    const bHash = existsSync(B.disk('T/R6/big.bin')) ? sha(readFileSync(B.disk('T/R6/big.bin'))) : null;
    const bCount = (await B.files('T/R6/')).filter((p) => p.endsWith('.md')).length;
    return {
      verdict: bHash === sha(big) && bCount === 30 ? 'ok' : 'fail',
      observed: `files in working copy at reload=${partial}/31; next sync on A ok=${r.ok}; B notes=${bCount}/30; B big.bin intact=${bHash === sha(big)}; stable=${c.quiet}`,
    };
  },
);

await scenario(
  'R7',
  "B has the note open and types; A's change arrives while B types (the note is live on B)",
  "Both the typed text and A's change survive",
  async () => {
    await A.write('T/R7/open.md', 'line 1\nline 2\n');
    await converge();
    await tick();
    await A.write('T/R7/open.md', 'line 1\nline 2\nadded on A\n');
    await sync(A);
    await B.v.eval(
      `const f = app.vault.getFileByPath(args.f); const leaf = app.workspace.getLeaf(true); await leaf.openFile(f);
		 await new Promise(r => setTimeout(r, 1500));
		 leaf.view.editor.replaceRange('typed on B\\n', { line: 0, ch: 0 }); window.__r7leaf = leaf; return true;`,
      { f: `${B.base}T/R7/open.md` },
    );
    const rB = await sync(B);
    await sleep(4000);
    const editor = await B.v.eval('return window.__r7leaf.view.editor.getValue();');
    await B.v.eval('window.__r7leaf.detach(); return true;');
    await sleep(3000);
    await converge();
    const x = await contents('T/R7/open.md');
    const typed = x.A?.includes('typed on B') && x.B?.includes('typed on B');
    const fromA = x.A?.includes('added on A') && x.B?.includes('added on A');
    return {
      verdict: typed && fromA && x.A === x.B ? 'ok' : typed || fromA ? 'surprise' : 'loss',
      observed: `B wrote ${JSON.stringify(rB.written)}; editor after sync=${JSON.stringify(editor)}; final A=${JSON.stringify(x.A)}; final B=${JSON.stringify(x.B)}; copies=${JSON.stringify(await conflicts(B, 'T/R7/'))}`,
    };
  },
);

await scenario(
  'R8',
  'Names that start with _ or . (e.g. _templates/, _inbox.md, .hidden.md)',
  'They sync like other notes',
  async () => {
    await A.write('T/R8/_templates/daily.md', 'template\n');
    await A.write('T/R8/_inbox.md', 'inbox\n');
    await A.write('T/R8/normal.md', 'normal\n');
    writeFileSync(A.disk('T/R8/.hidden.md'), 'hidden\n');
    await sleep(1000);
    const c = await converge();
    const onB = {
      underscoreFolder: await B.exists('T/R8/_templates/daily.md'),
      underscoreFile: await B.exists('T/R8/_inbox.md'),
      normal: await B.exists('T/R8/normal.md'),
      dotFile: existsSync(B.disk('T/R8/.hidden.md')),
    };
    return {
      verdict: onB.underscoreFolder && onB.underscoreFile ? 'ok' : 'surprise',
      observed: `on B: ${JSON.stringify(onB)}; working copy=${JSON.stringify(remote.list('T/R8'))}; stable=${c.quiet}`,
    };
  },
);

await scenario(
  'R9',
  'Modification time of a note downloaded to B',
  'B keeps the time of the last edit on A',
  async () => {
    await A.write('T/R9/old.md', 'written long ago\n', { mtime: Date.UTC(2020, 0, 1) });
    await converge();
    const a = (await A.stat('T/R9/old.md')).mtime;
    const b = (await B.stat('T/R9/old.md')).mtime;
    return {
      verdict: a === b ? 'ok' : 'surprise',
      observed: `A mtime=${new Date(a).toISOString()}, B mtime=${new Date(b).toISOString()} (Git does not store times)`,
    };
  },
);

await scenario(
  'R10',
  'B deletes a local folder to download it again',
  'The folder comes back (A and the remote keep it), or a revert restores it',
  async () => {
    for (const n of ['a', 'b', 'c']) await A.write(`T/R10/Folder/${n}.md`, `${n}\n`);
    await converge();
    await emptyTrash(A);
    await B.remove('T/R10/Folder');
    const c = await converge();
    const onA = (await A.files('T/R10/')).length;
    const onB = (await B.files('T/R10/')).length;
    // Recovery: Revert the unsaved deletions (Show unsaved changes → Revert selected).
    const rev = await revert(['a', 'b', 'c'].map((n) => `T/R10/Folder/${n}.md`));
    await converge();
    const afterA = (await A.files('T/R10/')).length;
    const afterB = (await B.files('T/R10/')).length;
    const inTrash = await trashed(A, ['a.md', 'b.md', 'c.md']);
    const restored = afterA === 3 && afterB === 3;
    return {
      verdict: onA === 3 && onB === 3 ? 'ok' : restored || inTrash === 3 ? 'surprise' : 'loss',
      observed: `after the deletion: notes on A=${onA}/3, on B=${onB}/3, in working copy=${remote.list('T/R10').length}/3, in the trash of A=${inTrash}/3; stable=${c.quiet}; after Revert of the 3 paths (reverted=${rev.reverted}): A=${afterA}/3, B=${afterB}/3`,
    };
  },
);

await scenario(
  'R11',
  'B deletes all notes in its synced folder to download everything again',
  'B downloads everything again and deletes nothing elsewhere',
  async () => {
    const synced = (await A.files('')).length;
    await B.v.eval(
      `const base = args.base; const root = base ? app.vault.getAbstractFileByPath(base.slice(0, -1)) : app.vault.getRoot();
		 for (const f of [...root.children]) await app.vault.delete(f, true); return true;`,
      { base: B.base },
    );
    await sleep(500);
    const r1 = await sync(B);
    const wcAfterB = remote.list('').length;
    // The plugin holds the deletions and asks. The user restores the files.
    const held = await B.v.answerHeldDeletions('restore');
    const c = await converge();
    const countA = (await A.files('')).length;
    const countB = (await B.files('')).length;
    const leftA = (await A.files('')).slice(0, 30);
    const wcAfter = remote.list('').length;
    let rec = null;
    if (countA < synced) {
      const lost = (await unsaved()).filter((u) => u.change === 'deleted').map((u) => u.path.slice(CFG.remote.length));
      const rv = await revert(lost);
      await converge();
      rec = { reverted: rv.reverted, A: (await A.files('')).length, B: (await B.files('')).length };
    }
    return {
      verdict: r1.ok && countB === synced && countA === synced ? 'ok' : 'loss',
      observed: `B's first sync ok=${r1.ok}, notices=${JSON.stringify(r1.notices.map((n) => n.slice(0, 160)))}; held deletions=${held}, answered with Restore all; in working copy right after B's sync=${wcAfterB}, after the next syncs=${wcAfter}; files on A after=${countA}/${synced} (${JSON.stringify(leftA)}), on B=${countB}/${synced}; recovery with Revert of the unsaved deletions=${JSON.stringify(rec)}; stable=${c.quiet}`,
    };
  },
);

await scenario(
  'R12',
  'Every file is deleted in the repo by another Git client (after a save)',
  'The devices upload their notes again, delete nothing locally, and keep syncing',
  async () => {
    await converge();
    await save();
    const countA = (await A.files('')).length;
    other('delete everything', (_p, dir) => gitIn(dir, 'rm', '-r', '-q', CFG.remote || '.'));
    const rA = await sync(A);
    const rB = await sync(B);
    const c = await converge();
    const countA2 = (await A.files('')).length;
    const countB2 = (await B.files('')).length;
    // Recovery: the other client brings the files back (git revert).
    other('bring everything back', (_p, dir) =>
      gitIn(
        dir,
        '-c',
        'user.name=Other client',
        '-c',
        'user.email=other@example.invalid',
        'revert',
        '--no-edit',
        'HEAD',
      ),
    );
    const c2 = await converge();
    return {
      verdict: countA2 === countA ? 'ok' : 'surprise',
      observed: `files on A before=${countA}, after=${countA2}, on B after=${countB2}; A ok=${rA.ok} notices=${JSON.stringify(rA.notices.map((n) => n.slice(0, 160)))}; B ok=${rB.ok} notices=${JSON.stringify(rB.notices.map((n) => n.slice(0, 160)))}; stable=${c.quiet}; after git revert of that commit: A has ${(await A.files('')).length}, B has ${(await B.files('')).length}, stable=${c2.quiet}`,
    };
  },
);

for (const x of [A, B]) x.v.close();
log('\n=== Summary');
for (const r of results) log(`${r.id.padEnd(4)} ${String(r.verdict).padEnd(9)} ${r.title}`);
