// The libraries that the spike compares with the small client in git-client.ts.
// Each function clones a branch, commits files to it, and pushes it.
// All of them get the same function for the requests, which uses requestUrl.
import iso from 'isomorphic-git';
import { createGit, MemoryFileSystem } from 'just-git';
import { commit as justCommit } from 'just-git/repo';
import initWasmGit from 'wasm-git/lg2_async.js';
import wasmBinary from 'wasm-git/lg2_async.wasm';
import { concat, type Http, type Person } from './git-client.ts';

export interface Job {
  url: string;
  branch: string;
  files: Record<string, string>;
  author: Person;
  http: Http;
  /** Gives the name of the current part, because Obsidian can close during it. */
  stage: (name: string) => Promise<void>;
}

// ------------------------------------------------------------ isomorphic-git

interface Stat {
  type: 'file' | 'dir';
  size: number;
  mtimeMs: number;
}

/** The file functions that isomorphic-git needs. The device gives them, or a map in memory. */
export interface Disk {
  read(path: string): Promise<Uint8Array | null>;
  write(path: string, data: Uint8Array): Promise<void>;
  stat(path: string): Promise<Stat | null>;
  list(path: string): Promise<string[]>;
  mkdir(path: string): Promise<void>;
  remove(path: string): Promise<void>;
  rmdir(path: string): Promise<void>;
}

export function memoryDisk(): Disk {
  const files = new Map<string, Uint8Array>();
  const folders = new Map<string, Set<string>>([['', new Set()]]);
  const split = (path: string) => {
    const at = path.lastIndexOf('/');
    return [path.slice(0, Math.max(0, at)), path.slice(at + 1)] as const;
  };
  const need = (folder: string) => {
    const inside = folders.get(folder);
    if (!inside) throw missing(folder);
    return inside;
  };
  return {
    read: async (path) => files.get(path) ?? null,
    async write(path, data) {
      const [folder, name] = split(path);
      need(folder).add(name);
      files.set(path, data);
    },
    async stat(path) {
      const data = files.get(path);
      if (data) return { type: 'file', size: data.byteLength, mtimeMs: 0 };
      return folders.has(path) ? { type: 'dir', size: 0, mtimeMs: 0 } : null;
    },
    list: async (path) => [...need(path)],
    async mkdir(path) {
      const [folder, name] = split(path);
      need(folder).add(name);
      if (!folders.has(path)) folders.set(path, new Set());
    },
    async remove(path) {
      const [folder, name] = split(path);
      need(folder).delete(name);
      files.delete(path);
    },
    async rmdir(path) {
      const [folder, name] = split(path);
      need(folder).delete(name);
      folders.delete(path);
    },
  };
}

const missing = (path: string) => Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' });

function isoFs(disk: Disk) {
  const clean = (path: string) =>
    path
      .split('/')
      .filter((part) => part && part !== '.')
      .join('/');
  const stat = async (path: string) => {
    const s = await disk.stat(clean(path));
    if (!s) throw missing(path);
    return {
      ...{ size: s.size, mtimeMs: s.mtimeMs, ctimeMs: s.mtimeMs, mode: s.type === 'file' ? 0o100644 : 0o40000 },
      ...{ type: s.type, uid: 0, gid: 0, ino: 0, dev: 0 },
      isFile: () => s.type === 'file',
      isDirectory: () => s.type === 'dir',
      isSymbolicLink: () => false,
    };
  };
  const unsupported = async () => {
    throw new Error('symbolic links are not supported');
  };
  return {
    promises: {
      async readFile(path: string, options?: string | { encoding?: string }) {
        const data = await disk.read(clean(path));
        if (!data) throw missing(path);
        const encoding = typeof options === 'string' ? options : options?.encoding;
        return encoding === 'utf8' ? new TextDecoder().decode(data) : data;
      },
      writeFile: (path: string, data: string | Uint8Array) =>
        disk.write(clean(path), typeof data === 'string' ? new TextEncoder().encode(data) : new Uint8Array(data)),
      readdir: (path: string) => disk.list(clean(path)),
      mkdir: (path: string) => disk.mkdir(clean(path)),
      unlink: (path: string) => disk.remove(clean(path)),
      rmdir: (path: string) => disk.rmdir(clean(path)),
      stat,
      lstat: stat,
      readlink: unsupported,
      symlink: unsupported,
    },
  };
}

const isoHttp = (http: Http) => ({
  async request(r: {
    url: string;
    method?: string;
    headers?: Record<string, string>;
    body?: AsyncIterableIterator<Uint8Array> | Uint8Array[];
  }) {
    const parts: Uint8Array[] = [];
    if (r.body) for await (const part of r.body) parts.push(part);
    const response = await http({
      url: r.url,
      method: r.method ?? 'GET',
      headers: r.headers ?? {},
      body: r.body && concat(parts),
    });
    return {
      url: r.url,
      method: r.method ?? 'GET',
      headers: response.headers,
      statusCode: response.status,
      statusMessage: String(response.status),
      body: (async function* () {
        yield response.body;
      })(),
    };
  },
});

/** As Obsidian Git does: a checkout on the disk, `add` for each file, `commit`, `push`. */
export async function isomorphicCheckout(job: Job, disk: Disk, dir: string): Promise<void> {
  const common = { fs: isoFs(disk), dir: `/${dir}`, cache: {} };
  const http = isoHttp(job.http);
  await job.stage('clone');
  await iso.clone({ ...common, http, url: job.url, ref: job.branch, singleBranch: true, depth: 1 });
  await job.stage('status');
  await iso.statusMatrix(common);
  await job.stage('commit');
  for (const [path, text] of Object.entries(job.files)) {
    await common.fs.promises.writeFile(`/${dir}/${path}`, text);
    await iso.add({ ...common, filepath: path });
  }
  await iso.commit({ ...common, message: 'isomorphic-git', author: job.author });
  await job.stage('push');
  await iso.push({ ...common, http, ref: job.branch });
}

/** The best case for isomorphic-git: in memory and without a checkout. It still downloads all the files. */
export async function isomorphicBare(job: Job): Promise<void> {
  const common = { fs: isoFs(memoryDisk()), dir: '/', gitdir: '/.git', cache: {} };
  const http = isoHttp(job.http);
  await job.stage('clone');
  await iso.clone({ ...common, http, url: job.url, ref: job.branch, singleBranch: true, depth: 1, noCheckout: true });
  await job.stage('commit');
  const ref = `refs/heads/${job.branch}`;
  const parent = await iso.resolveRef({ ...common, ref });
  const write = async (oid: string | null, files: [string, string][]): Promise<string> => {
    const entries = new Map(oid ? (await iso.readTree({ ...common, oid })).tree.map((e) => [e.path, e] as const) : []);
    const folders = new Map<string, [string, string][]>();
    for (const [path, text] of files) {
      const slash = path.indexOf('/');
      if (slash < 0) {
        const blob = await iso.writeBlob({ ...common, blob: new TextEncoder().encode(text) });
        entries.set(path, { mode: '100644', path, oid: blob, type: 'blob' });
      } else {
        const folder = path.slice(0, slash);
        folders.set(folder, [...(folders.get(folder) ?? []), [path.slice(slash + 1), text]]);
      }
    }
    for (const [folder, inside] of folders) {
      const tree = await write(entries.get(folder)?.oid ?? null, inside);
      entries.set(folder, { mode: '040000', path: folder, oid: tree, type: 'tree' });
    }
    return iso.writeTree({ ...common, tree: [...entries.values()] });
  };
  const { commit } = await iso.readCommit({ ...common, oid: parent });
  const tree = await write(commit.tree, Object.entries(job.files));
  await iso.commit({ ...common, message: 'isomorphic-git', author: job.author, tree, parent: [parent], ref });
  await job.stage('push');
  await iso.push({ ...common, http, ref: job.branch, remoteRef: ref });
}

// ------------------------------------------------------------ just-git

export async function justGit(job: Job): Promise<void> {
  const fs = new MemoryFileSystem();
  const git = createGit({
    fs,
    cwd: '/repo',
    identity: job.author,
    network: {
      async fetch(input, init) {
        const request = new Request(input as RequestInfo, init as RequestInit);
        const body = new Uint8Array(await request.arrayBuffer());
        const response = await job.http({
          url: request.url,
          method: request.method,
          headers: Object.fromEntries(request.headers),
          body: request.method === 'GET' ? undefined : body,
        });
        return new Response(response.body, { status: response.status, headers: response.headers });
      },
    },
  });
  const run = async (command: string, cwd = '/repo') => {
    const { exitCode, stderr } = await git.exec(command, { cwd });
    if (exitCode !== 0) throw new Error(`${command.split(' ').slice(0, 2).join(' ')}: ${stderr.trim()}`);
  };
  await job.stage('clone');
  await run(`git clone --depth 1 --no-checkout -b ${job.branch} ${job.url} /repo`, '/');
  await job.stage('commit');
  const repo = await git.findRepo({ cwd: '/repo' });
  if (!repo) throw new Error('there is no repo after the clone');
  await justCommit(repo, { files: job.files, message: 'just-git', author: job.author, branch: job.branch });
  await job.stage('push');
  await run(`git push origin ${job.branch}`);
}

// ------------------------------------------------------------ wasm-git

/**
 * libgit2 as WebAssembly. Its clone always downloads the full history, and its
 * `push` accepts no arguments and pushes the current branch.
 *
 * wasm-git asks for XMLHttpRequest, which the rules for other origins stop on
 * Git hosts. run.ts changes its code to use this class. Obsidian Git could not
 * use wasm-git, because the file functions of Obsidian are asynchronous. Here
 * this is not a problem, because the clone is only in memory.
 */
class RequestUrlXhr {
  static http: Http;
  responseType = '';
  response: ArrayBuffer = new ArrayBuffer(0);
  status = 0;
  onload: (() => void) | null = null;
  private request: { method: string; url: string; headers: Record<string, string> } = {
    method: '',
    url: '',
    headers: {},
  };

  open(method: string, url: string): void {
    this.request = { method, url, headers: {} };
  }
  setRequestHeader(name: string, value: string): void {
    this.request.headers[name] = value;
  }
  send(body?: ArrayBuffer): void {
    RequestUrlXhr.http({ ...this.request, body: body && new Uint8Array(body) }).then(
      (r) => {
        this.status = r.status;
        this.response = r.body.slice().buffer;
        this.onload?.();
      },
      // libgit2 finds an empty answer and stops with an error. Without this call, it waits forever.
      () => this.onload?.(),
    );
  }
}

export async function wasmGit(job: Job): Promise<void> {
  RequestUrlXhr.http = job.http;
  (globalThis as { __spikeXhr?: unknown }).__spikeXhr = RequestUrlXhr;
  const output: string[] = [];
  await job.stage('start');
  const keep = (line: string) => void output.push(line);
  const lg = await initWasmGit({
    // The usual code asks for the file through the network.
    instantiateWasm(imports, done) {
      void WebAssembly.instantiate(wasmBinary, imports).then(({ instance }) => done(instance));
      return {};
    },
    print: keep,
    printErr: keep,
  });
  // The asynchronous build does not return the exit code. Its errors are only in the output.
  const run = async (...args: string[]) => {
    output.length = 0;
    await lg.callMain([...args]);
    const error = output.find((line) => /\b(error|fatal|failed|cannot|usage)\b/i.test(line));
    if (error) throw new Error(`${args[0]}: ${error}`);
  };
  lg.FS.writeFile(
    '/home/web_user/.gitconfig',
    `[user]\nname = ${job.author.name}\nemail = ${job.author.email}\n[init]\ndefaultBranch = main\n`,
  );
  await job.stage('clone');
  await run('clone', job.url, '/repo');
  lg.FS.chdir('/repo');
  await job.stage('commit');
  await run('checkout', job.branch);
  for (const [path, text] of Object.entries(job.files)) {
    lg.FS.writeFile(`/repo/${path}`, text);
    await run('add', path);
  }
  await run('commit', '-m', 'wasm-git');
  await job.stage('push');
  await run('push');
}
