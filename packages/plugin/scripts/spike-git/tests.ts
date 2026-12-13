// The tests of the Git spike. They do not use Obsidian: main.ts runs them on a
// device, and run.ts --here runs them in Node.
import type { Facts, Test } from '../spike-large/runner.ts';
import { GitRemote, type Http, listFiles, type Person, RejectedError, ZERO, zlib } from './git-client.ts';
import { type Disk, isomorphicBare, isomorphicCheckout, type Job, justGit, wasmGit } from './libraries.ts';

const MIB = 1024 * 1024;
const PIECE = 4 * MIB;
const ANNA: Person = { name: 'Anna', email: 'anna@example.invalid' };
const round = (n: number) => Math.round(n * 10) / 10;

export interface Env {
  http: Http;
  /** The address of the Mac, with the key. */
  mac: string;
  disk: Disk;
  /** A folder that no sync sends. */
  folder: string;
  device: () => Promise<Facts>;
  /** A short name for this run. The branches of the run start with it. */
  run: string;
}

export function randomBytes(size: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(size);
  for (let i = 0; i < size; i += 65_536) crypto.getRandomValues(out.subarray(i, Math.min(size, i + 65_536)));
  return out;
}

/** Measures the requests of a test, and the longest time for which the app did not answer to a touch. */
export async function measured(http: Http, work: (http: Http) => Promise<Facts | undefined>): Promise<Facts> {
  let [requests, up, down, largestUp, largestDown, waiting] = [0, 0, 0, 0, 0, 0];
  let [last, frozen] = [performance.now(), 0];
  const clock = setInterval(() => {
    const now = performance.now();
    frozen = Math.max(frozen, now - last - 50);
    last = now;
  }, 50);
  try {
    const facts = await work(async (r) => {
      const from = performance.now();
      const response = await http(r);
      waiting += performance.now() - from;
      requests++;
      up += r.body?.byteLength ?? 0;
      down += response.body.byteLength;
      largestUp = Math.max(largestUp, r.body?.byteLength ?? 0);
      largestDown = Math.max(largestDown, response.body.byteLength);
      return response;
    });
    return {
      ...facts,
      requests,
      upKib: round(up / 1024),
      downKib: round(down / 1024),
      largestUpKib: round(largestUp / 1024),
      largestDownKib: round(largestDown / 1024),
      networkMs: Math.round(waiting),
      frozenMs: Math.round(Math.max(frozen, performance.now() - last - 50)),
    };
  } finally {
    clearInterval(clock);
  }
}

const note = (i: number) =>
  `# New note ${i}\n\nFrom a phone. Ümläute, 日本語, 🎉\n${'Some text for this note. '.repeat(40)}\n`;
/** Notes in existing folders, and in a new one. */
const notes = (count: number): Record<string, string> =>
  Object.fromEntries(
    Array.from({ length: count }, (_, i) => [`Notes/Folder ${i % 7}/Phone ${i}.md`, note(i)] as const),
  );
const asBytes = (files: Record<string, string>) =>
  new Map(Object.entries(files).map(([p, t]) => [p, new TextEncoder().encode(t)] as const));

/** Asks git on the Mac about a pushed branch. The test is not successful if the commit is not as expected. */
async function verify(env: Env, repo: string, branch: string, changed: number): Promise<{ blob: string | null }> {
  const r = await env.http({ url: `${env.mac}/check/${repo}/${branch}`, method: 'GET', headers: {} });
  const found = JSON.parse(new TextDecoder().decode(r.body)) as Record<string, unknown>;
  if (r.status !== 200) throw new Error(`git on the Mac did not accept the branch: ${String(found.error)}`);
  if (found.author !== ANNA.name || found.changed !== changed || found.parents !== 1)
    throw new Error(`the commit is not as expected: ${JSON.stringify(found)}`);
  return { blob: found.blob as string | null };
}

export function tests(env: Env): Test[] {
  const remote = (repo: string, http: Http) => new GitRemote(`${env.mac}/git/${repo}.git`, http);
  const branch = (name: string) => `t-${env.run}-${name}`;

  /** One commit of three notes with a library, from the clone to the push. */
  const library = (id: string, title: string, repo: string, work: (job: Job) => Promise<void>): Test => ({
    id,
    title,
    timeoutMs: 5 * 60_000,
    run: async (stage) => {
      const files = notes(3);
      await env.http({ url: `${env.mac}/branch/${repo}/${branch(id)}`, method: 'POST', headers: {} });
      const facts = await measured(env.http, async (http) => {
        const times: Record<string, number> = {};
        let [current, from] = ['', performance.now()];
        const mark = () => {
          if (current) times[current] = Math.round(performance.now() - from);
        };
        await work({
          url: `${env.mac}/git/${repo}.git`,
          branch: branch(id),
          files,
          author: ANNA,
          http,
          stage: async (name) => {
            mark();
            await stage(name);
            [current, from] = [name, performance.now()];
          },
        });
        mark();
        return { ms: times };
      });
      await verify(env, repo, branch(id), 3);
      return facts;
    },
  });

  const large = (id: string, title: string, mb: number, pieceMb: number | null): Test => ({
    id,
    title,
    timeoutMs: 10 * 60_000,
    run: async (stage) => {
      const content = randomBytes(mb * MIB);
      const [target, temporary] = [branch(id), `refs/heads/${branch(`${id}-part`)}`];
      let sha = '';
      const facts = await measured(env.http, async (http) => {
        const git = remote('files', http);
        const s = await git.snapshot('refs/heads/main');
        const commit = (file: Uint8Array | { sha: string }) =>
          git.commit(s, `refs/heads/${target}`, new Map([['Attachments/Video.mp4', file]]), ANNA, 'A video', null);
        await stage('push');
        if (pieceMb === null) {
          await commit(content);
          return undefined;
        }
        const part = await git.pushInPieces(content, pieceMb * MIB, temporary);
        sha = part.sha;
        await stage('commit');
        await commit({ sha });
        await git.push([{ ref: temporary, from: part.commit, to: ZERO }], []);
        return { hashMs: Math.round(part.hashMs) };
      });
      const { blob } = await verify(env, 'files', target, 1);
      if (sha && blob !== sha) throw new Error('the file on the host has a different sha');
      return facts;
    },
  });

  return [
    { id: 'device', title: 'this device', run: env.device },
    { id: 'zlib', title: 'compress notes with the browser and with pako', run: compareZlib },

    // ---- The small client
    {
      id: 'own-read',
      title: 'small client: read the folders of 5,000 notes',
      run: () =>
        measured(env.http, async (http) => {
          const git = remote('vault', http);
          const capabilities = await git.capabilities();
          const s = await git.snapshot('refs/heads/main');
          return { files: listFiles(s).size, protocol: capabilities.find((c) => c.startsWith('fetch=')) };
        }),
    },
    ...[1, 50].map(
      (count): Test => ({
        id: `own-commit-${count}`,
        title: `small client: commit and push ${count} notes to the large vault`,
        run: async () => {
          const target = branch(`own-${count}`);
          const facts = await measured(env.http, async (http) => {
            const git = remote('vault', http);
            const s = await git.snapshot('refs/heads/main');
            await git.commit(s, `refs/heads/${target}`, asBytes(notes(count)), ANNA, `Save ${count}`, null);
            return undefined;
          });
          await verify(env, 'vault', target, count);
          return facts;
        },
      }),
    ),
    {
      id: 'own-race',
      title: 'small client: a different Git client pushes first',
      run: () =>
        measured(env.http, async (http) => {
          const git = remote('small', http);
          const [name, ref] = [branch('race'), `refs/heads/${branch('race')}`];
          const s = await git.snapshot('refs/heads/main');
          await git.commit(s, ref, asBytes(notes(1)), ANNA, 'First', null);
          await env.http({ url: `${env.mac}/outside/small/${name}`, method: 'POST', headers: {} });
          const rejected = await git.commit({ ...s }, ref, asBytes(notes(2)), ANNA, 'Second').then(
            () => false,
            (e) => e instanceof RejectedError,
          );
          if (!rejected) throw new Error('the push replaced the commit of the other client');
          // Find the file of the other client, read it, and commit after it.
          const now = await git.snapshot(ref);
          const before = listFiles(await git.snapshot('refs/heads/main'));
          const added = [...listFiles(now)].filter(([path]) => !before.has(path) && path === 'Outside.md');
          const content = await git.blobs(added.map(([, sha]) => sha));
          const text = new TextDecoder().decode([...content.values()][0]);
          if (text !== 'From the desktop.') throw new Error(`the file of the other client contains "${text}"`);
          await git.commit(now, ref, asBytes(notes(2)), ANNA, 'Second');
          return { rejected, readTheChange: true };
        }),
    },

    // ---- The libraries, with a small repo
    library('just-small', 'just-git: 300 notes', 'small', justGit),
    library('wasm-small', 'wasm-git: 300 notes', 'small', wasmGit),
    library('iso-small', 'isomorphic-git in memory: 300 notes', 'small', isomorphicBare),
    library('iso-disk-small', 'isomorphic-git as in Obsidian Git: 300 notes', 'small', async (job) => {
      const dir = `${env.folder}/iso`;
      await removeFolder(env.disk, dir);
      await env.disk.mkdir(dir);
      await isomorphicCheckout(job, env.disk, dir);
      await job.stage('remove its files');
      await removeFolder(env.disk, dir);
    }),

    // ---- Large files
    large('file-8', 'push a file of 8 MiB in one request', 8, null),
    large('file-16', 'push a file of 16 MiB in one request', 16, null),
    large('pieces-32', 'push a file of 32 MiB in pieces of 4', 32, 4),
    large('pieces-100', 'push a file of 100 MiB in pieces of 4', 100, 4),
    ...(['https', 'mac'] as const).map(
      (where): Test => ({
        id: `fetch-${where}`,
        title: where === 'https' ? 'fetch without requestUrl: GitHub' : 'fetch without requestUrl: the Mac',
        timeoutMs: 60_000,
        run: () => (where === 'https' ? corsOnGitHub() : corsOnMac(env, 4)),
      }),
    ),

    // ---- Tests that can close Obsidian
    { id: 'fetch-mac-100', title: 'fetch 100 MiB without requestUrl', run: () => corsOnMac(env, 100) },
    library('just-vault', 'just-git: 5,000 notes, 40 MiB of pictures', 'vault', justGit),
    library('iso-vault', 'isomorphic-git: 5,000 notes, 40 MiB of pictures', 'vault', isomorphicBare),
    library('wasm-vault', 'wasm-git: 5,000 notes, 40 MiB of pictures', 'vault', wasmGit),
  ];
}

async function removeFolder(disk: Disk, path: string): Promise<void> {
  if (!(await disk.stat(path))) return;
  for (const name of await disk.list(path)) {
    const inside = `${path}/${name}`;
    if ((await disk.stat(inside))?.type === 'dir') await removeFolder(disk, inside);
    else await disk.remove(inside);
  }
  await disk.rmdir(path);
}

async function compareZlib(): Promise<Facts> {
  const pieces = Array.from({ length: 500 }, (_, i) => new TextEncoder().encode(note(i)));
  let from = performance.now();
  const packed: Uint8Array[] = [];
  for (const p of pieces) packed.push(await zlib.deflate(p));
  const deflateMs = Math.round(performance.now() - from);
  from = performance.now();
  const right = packed.every((p, i) => zlib.inflate(p).byteLength === pieces[i]!.byteLength);
  const inflateMs = Math.round(performance.now() - from);
  from = performance.now();
  await zlib.deflate(randomBytes(PIECE));
  return {
    right,
    deflate500NotesMs: deflateMs,
    inflate500NotesMs: inflateMs,
    deflate4MibMs: Math.round(performance.now() - from),
  };
}

/** Public addresses, and no login. It tells if a web page can use the Git address or the API of GitHub. */
async function corsOnGitHub(): Promise<Facts> {
  const ask = (url: string) =>
    fetch(url).then(
      (r) => `status ${r.status}`,
      (e) => `rejected: ${e instanceof Error ? e.message : String(e)}`,
    );
  return {
    git: await ask('https://github.com/octocat/Hello-World.git/info/refs?service=git-upload-pack'),
    api: await ask('https://api.github.com/zen'),
  };
}

async function corsOnMac(env: Env, mb: number): Promise<Facts> {
  let from = performance.now();
  const sent = await fetch(`${env.mac}/cors/sink`, { method: 'POST', body: randomBytes(mb * MIB) });
  const { received } = (await sent.json()) as { received: number };
  const sendMs = Math.round(performance.now() - from);
  from = performance.now();
  const got = await fetch(`${env.mac}/cors/bytes/${mb * MIB}`);
  const reader = got.body!.getReader();
  let [down, chunks] = [0, 0];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    down += value.byteLength;
    chunks++;
  }
  const right = received === mb * MIB && down === mb * MIB;
  return { right, sendMs, downloadMs: Math.round(performance.now() - from), chunks };
}

export interface Host {
  url: string;
  username: string;
  token: string;
}

async function mainBranch(git: GitRemote): Promise<string | null> {
  for (const ref of ['refs/heads/main', 'refs/heads/master']) if (await git.ref(ref)) return ref;
  return null;
}

/**
 * The small client against a real Git host, for example GitHub with a
 * fine-grained token. It makes branches that start with `vault-colab-spike-`
 * and deletes them at the end. It never changes a different branch. The results
 * contain the name of the host, but not the repo and not the token.
 */
export function hostTests(env: Env, host: Host): Test[] {
  const name = new URL(host.url).hostname;
  const ref = `refs/heads/vault-colab-spike-${env.run}`;
  const part = `${ref}-part`;
  const remote = (http: Http) => new GitRemote(host.url, http, host.username || host.token ? host : undefined);
  const test = (id: string, title: string, run: (git: GitRemote) => Promise<Facts | undefined>): Test => ({
    id,
    title: `${name}: ${title}`,
    timeoutMs: 10 * 60_000,
    run: () =>
      measured(env.http, async (http) => {
        const git = remote(http);
        if (!(await mainBranch(git))) {
          // In an empty repo, the first branch of the test becomes the default branch. Hosts do not delete that one.
          throw new Error('the repo has no main or master branch. Add a README on the host first');
        }
        return run(git);
      }).catch((e: unknown) => {
        // The address of a request can be in a message. Do not put it into the results.
        const text = e instanceof Error ? e.message : String(e);
        throw new Error(text.replaceAll(host.url, '<repo>').replaceAll(host.token || '\0', '<token>'));
      }),
  });
  return [
    test('host-read', 'functions and folders', async (git) => {
      const capabilities = await git.capabilities();
      const s = await git.snapshot((await mainBranch(git))!);
      return {
        host: name,
        protocol: capabilities.find((c) => c.startsWith('fetch=')),
        files: listFiles(s).size,
      };
    }),
    test('host-commit', 'push 50 notes to a new branch, then change one', async (git) => {
      const empty = { commit: null, tree: null, trees: new Map() };
      await git.commit(empty, ref, asBytes(notes(50)), ANNA, 'Vault Colab test');
      const s = await git.snapshot(ref);
      const [path] = [...listFiles(s).keys()];
      await git.commit(s, ref, new Map([[path!, new TextEncoder().encode('Changed')]]), ANNA, 'Change one note');
      const now = await git.snapshot(ref);
      const sha = listFiles(now).get(path!)!;
      const text = new TextDecoder().decode((await git.blobs([sha])).get(sha));
      return { files: listFiles(now).size, readBack: text === 'Changed' };
    }),
    test('host-race', 'a push with an old position is rejected', async (git) => {
      const s = await git.snapshot(ref);
      await git.commit({ ...s }, ref, asBytes(notes(1)), ANNA, 'First');
      const rejected = await git.commit({ ...s }, ref, new Map([['b.md', new Uint8Array(3)]]), ANNA, 'Second').then(
        () => false,
        (e) => e instanceof RejectedError,
      );
      if (!rejected) throw new Error('the host accepted the push');
      return { rejected };
    }),
    test('host-pieces', 'push a file of 24 MiB in pieces of 4', async (git) => {
      const content = randomBytes(24 * MIB);
      const { sha, commit, hashMs } = await git.pushInPieces(content, PIECE, part);
      const s = await git.snapshot(ref);
      await git.commit(s, ref, new Map([['Attachments/Video.mp4', { sha }]]), ANNA, 'A video');
      await git.push([{ ref: part, from: commit, to: ZERO }], []);
      const found = listFiles(await git.snapshot(ref)).get('Attachments/Video.mp4') === sha;
      return { found, hashMs: Math.round(hashMs) };
    }),
    test('host-clean', 'delete the test branches', async (git) => {
      let deleted = 0;
      for (const r of [part, ref]) {
        const at = await git.ref(r);
        if (!at) continue;
        await git.push([{ ref: r, from: at, to: ZERO }], []);
        deleted++;
      }
      return { deleted };
    }),
  ];
}
