// A small Git client for the spike: the smart HTTP protocol, without a clone on
// the device and without a work tree. It does only the operations that a save
// needs:
//
// - It gets the commit and the trees of a branch, without the files
//   (`filter blob:none`, `deepen 1`).
// - It builds the new trees and the commit, and pushes only the new objects.
// - It pushes a large file in pieces (`pushInPieces`).
//
// It does not use Obsidian. The caller gives the function for the requests.
import { toHex } from '@vault-colab/shared';
import { Deflate, inflate, Z_FINISH, Z_STREAM_END, ZStream, zlibInflate, zlibInflateEnd, zlibInflateInit } from 'pako';

export interface HttpRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: Uint8Array<ArrayBuffer>;
}
export interface HttpResponse {
  status: number;
  headers: Record<string, string>;
  body: Uint8Array<ArrayBuffer>;
}
export type Http = (request: HttpRequest) => Promise<HttpResponse>;

export type ObjectKind = 'commit' | 'tree' | 'blob' | 'tag';
export interface GitObject {
  sha: string;
  kind: ObjectKind;
  data: Uint8Array;
}
export interface TreeEntry {
  mode: string;
  name: string;
  sha: string;
}
/** An entry of a pack to send: a full object, or the difference from an object that the host has. */
type PackEntry = { kind: ObjectKind; data: Uint8Array } | { base: string; delta: Uint8Array };

export const ZERO = '0'.repeat(40);
const KINDS: Record<number, ObjectKind> = { 1: 'commit', 2: 'tree', 3: 'blob', 4: 'tag' };
const KIND_NUMBERS: Record<ObjectKind, number> = { commit: 1, tree: 2, blob: 3, tag: 4 };
const AGENT = 'agent=git/vault-colab-spike';

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const bytesOf = (text: string) => encoder.encode(text);

export function concat(parts: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.byteLength;
  }
  return out;
}

function fromHex(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

async function sha1(data: Uint8Array<ArrayBuffer>): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-1', data));
}

export async function objectSha(kind: ObjectKind, data: Uint8Array): Promise<string> {
  return toHex(await sha1(concat([bytesOf(`${kind} ${data.byteLength}\0`), data])));
}

// ------------------------------------------------------------ zlib

/** The browser compresses outside the main thread. Devices without CompressionStream use pako. */
async function deflate(data: Uint8Array): Promise<Uint8Array> {
  if (typeof CompressionStream === 'undefined') {
    const d = new Deflate();
    d.push(data, true);
    return d.result as Uint8Array;
  }
  const stream = new Blob([data as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new CompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/**
 * Inflates one object of a pack. A pack does not contain the compressed length,
 * and DecompressionStream rejects the data after the end. Thus this uses zlib
 * directly, which gives the number of bytes that it read.
 */
function inflateAt(pack: Uint8Array, at: number, size: number): { data: Uint8Array; next: number } {
  const z = new ZStream();
  zlibInflateInit(z);
  z.input = pack;
  z.next_in = at;
  z.avail_in = pack.byteLength - at;
  // One more byte, because zlib must also read the end of an empty object.
  z.output = new Uint8Array(size + 1);
  z.next_out = 0;
  z.avail_out = size + 1;
  const status = zlibInflate(z, Z_FINISH);
  if (status !== Z_STREAM_END || z.total_out !== size) throw new Error(`the pack is damaged at ${at} (zlib ${status})`);
  const next = z.next_in;
  zlibInflateEnd(z);
  return { data: z.output.subarray(0, size), next };
}

// ------------------------------------------------------------ packet lines

const FLUSH = bytesOf('0000');
const DELIM = bytesOf('0001');

function line(text: string): Uint8Array {
  const data = bytesOf(text);
  return concat([bytesOf((data.byteLength + 4).toString(16).padStart(4, '0')), data]);
}

/** Each packet line. Null is a flush or a delimiter. */
function* packets(body: Uint8Array): Generator<Uint8Array | null> {
  let at = 0;
  while (at + 4 <= body.byteLength) {
    const length = Number.parseInt(decoder.decode(body.subarray(at, at + 4)), 16);
    if (Number.isNaN(length)) throw new Error(`not a packet line: ${decoder.decode(body.subarray(at, at + 80))}`);
    if (length < 4) {
      at += 4;
      yield null;
      continue;
    }
    yield body.subarray(at + 4, at + length);
    at += length;
  }
}

// ------------------------------------------------------------ packs

export async function readPack(pack: Uint8Array<ArrayBuffer>): Promise<Map<string, GitObject>> {
  const view = new DataView(pack.buffer, pack.byteOffset, pack.byteLength);
  if (view.getUint32(0) !== 0x5041434b) throw new Error('the answer contains no pack');
  const expected = toHex(pack.subarray(pack.byteLength - 20));
  if (toHex(await sha1(pack.subarray(0, pack.byteLength - 20))) !== expected) throw new Error('the pack is damaged');
  const count = view.getUint32(8);
  const objects = new Map<string, GitObject>();
  const byOffset = new Map<number, GitObject>();
  const waiting: { offset: number; base: number | string; delta: Uint8Array }[] = [];
  const keep = async (offset: number, kind: ObjectKind, data: Uint8Array) => {
    const object = { sha: await objectSha(kind, data), kind, data };
    objects.set(object.sha, object);
    byOffset.set(offset, object);
  };
  let at = 12;
  for (let i = 0; i < count; i++) {
    const offset = at;
    let byte = pack[at++]!;
    const type = (byte >> 4) & 7;
    let size = byte & 15;
    for (let shift = 4; byte & 0x80; shift += 7) {
      byte = pack[at++]!;
      size += (byte & 0x7f) * 2 ** shift;
    }
    let base: number | string | null = null;
    if (type === 6) {
      byte = pack[at++]!;
      let back = byte & 0x7f;
      while (byte & 0x80) {
        byte = pack[at++]!;
        back = (back + 1) * 128 + (byte & 0x7f);
      }
      base = offset - back;
    } else if (type === 7) {
      base = toHex(pack.subarray(at, at + 20));
      at += 20;
    }
    const { data, next } = inflateAt(pack, at, size);
    at = next;
    if (base !== null) waiting.push({ offset, base, delta: data });
    else await keep(offset, KINDS[type]!, data);
  }
  for (let left = waiting; left.length > 0; ) {
    const later: typeof waiting = [];
    for (const w of left) {
      const base = typeof w.base === 'number' ? byOffset.get(w.base) : objects.get(w.base);
      if (base) await keep(w.offset, base.kind, applyDelta(base.data, w.delta));
      else later.push(w);
    }
    if (later.length === left.length) throw new Error('the pack refers to an object that it does not contain');
    left = later;
  }
  return objects;
}

function applyDelta(base: Uint8Array, delta: Uint8Array): Uint8Array {
  let at = 0;
  const varint = () => {
    let value = 0;
    for (let shift = 0; ; shift += 7) {
      const byte = delta[at++]!;
      value += (byte & 0x7f) * 2 ** shift;
      if (!(byte & 0x80)) return value;
    }
  };
  if (varint() !== base.byteLength) throw new Error('the delta is for a different object');
  const out = new Uint8Array(varint());
  let to = 0;
  while (at < delta.byteLength) {
    const op = delta[at++]!;
    if (op & 0x80) {
      let [from, size] = [0, 0];
      for (let i = 0; i < 4; i++) if (op & (1 << i)) from += delta[at++]! * 2 ** (8 * i);
      for (let i = 0; i < 3; i++) if (op & (16 << i)) size += delta[at++]! * 2 ** (8 * i);
      size ||= 0x10000;
      out.set(base.subarray(from, from + size), to);
      to += size;
    } else {
      out.set(delta.subarray(at, at + op), to);
      at += op;
      to += op;
    }
  }
  return out;
}

/** The delta that adds `added` to the end of an object with `size` bytes. */
export function appendDelta(size: number, added: Uint8Array): Uint8Array {
  const out: number[] = [];
  for (let value of [size, size + added.byteLength]) {
    while (value >= 0x80) {
      out.push((value % 0x80) | 0x80);
      value = Math.floor(value / 0x80);
    }
    out.push(value);
  }
  // Copy the full base, in parts of 64 KiB as git does. Older versions of git do not accept larger parts.
  for (let from = 0; from < size; from += 0x10000) {
    const part = Math.min(0x10000, size - from);
    let op = 0x80;
    const args: number[] = [];
    for (let i = 0; i < 4; i++) {
      const byte = Math.floor(from / 2 ** (8 * i)) & 0xff;
      if (byte) {
        op |= 1 << i;
        args.push(byte);
      }
    }
    for (let i = 0; i < 2; i++) {
      const byte = part === 0x10000 ? 0 : (part >> (8 * i)) & 0xff;
      if (byte) {
        op |= 16 << i;
        args.push(byte);
      }
    }
    out.push(op, ...args);
  }
  // One instruction can insert 127 bytes or less.
  const body = new Uint8Array(added.byteLength + Math.ceil(added.byteLength / 127));
  let to = 0;
  for (let from = 0; from < added.byteLength; from += 127) {
    const part = added.subarray(from, from + 127);
    body[to++] = part.byteLength;
    body.set(part, to);
    to += part.byteLength;
  }
  return concat([new Uint8Array(out), body]);
}

async function buildPack(entries: readonly PackEntry[]): Promise<Uint8Array<ArrayBuffer>> {
  const head = new Uint8Array(12);
  const view = new DataView(head.buffer);
  view.setUint32(0, 0x5041434b);
  view.setUint32(4, 2);
  view.setUint32(8, entries.length);
  const parts: Uint8Array[] = [head];
  for (const e of entries) {
    const isDelta = 'delta' in e;
    const data = isDelta ? e.delta : e.data;
    const type = isDelta ? 7 : KIND_NUMBERS[e.kind];
    const header: number[] = [];
    let size = data.byteLength;
    let byte = (type << 4) | (size & 15);
    size = Math.floor(size / 16);
    while (size > 0) {
      header.push(byte | 0x80);
      byte = size & 0x7f;
      size = Math.floor(size / 128);
    }
    header.push(byte);
    parts.push(new Uint8Array(header));
    if (isDelta) parts.push(fromHex(e.base));
    parts.push(await deflate(data));
  }
  const body = concat(parts);
  return concat([body, await sha1(body)]);
}

// ------------------------------------------------------------ trees and commits

export function parseTree(data: Uint8Array): TreeEntry[] {
  const out: TreeEntry[] = [];
  for (let at = 0; at < data.byteLength; ) {
    const zero = data.indexOf(0, at);
    const [mode, ...name] = decoder.decode(data.subarray(at, zero)).split(' ');
    out.push({ mode: mode!, name: name.join(' '), sha: toHex(data.subarray(zero + 1, zero + 21)) });
    at = zero + 21;
  }
  return out;
}

const FOLDER = '40000';

/** Git sorts by bytes, and a folder sorts as if its name had a slash at the end. */
function compareEntries(a: TreeEntry, b: TreeEntry): number {
  const [x, y] = [a, b].map((e) => bytesOf(e.mode === FOLDER ? `${e.name}/` : e.name)) as [Uint8Array, Uint8Array];
  for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return x[i]! - y[i]!;
  return x.length - y.length;
}

function writeTree(entries: TreeEntry[]): Uint8Array {
  return concat([...entries].sort(compareEntries).flatMap((e) => [bytesOf(`${e.mode} ${e.name}\0`), fromHex(e.sha)]));
}

export interface Snapshot {
  /** Null for an empty repo. */
  commit: string | null;
  tree: string | null;
  trees: Map<string, TreeEntry[]>;
}

/** All the files of a snapshot: path and sha. */
export function listFiles(s: Snapshot, sha = s.tree, prefix = ''): Map<string, string> {
  const out = new Map<string, string>();
  for (const e of (sha && s.trees.get(sha)) || []) {
    if (e.mode === FOLDER) for (const [p, f] of listFiles(s, e.sha, `${prefix}${e.name}/`)) out.set(p, f);
    else out.set(prefix + e.name, e.sha);
  }
  return out;
}

/** The trees after the changes. A null sha deletes the file. Returns only the new trees, for the pack. */
async function changeTree(
  s: Snapshot,
  sha: string | null,
  changes: ReadonlyMap<string, string | null>,
  made: GitObject[],
): Promise<string | null> {
  const entries = new Map(((sha && s.trees.get(sha)) || []).map((e) => [e.name, e]));
  const folders = new Map<string, Map<string, string | null>>();
  for (const [path, blob] of changes) {
    const slash = path.indexOf('/');
    if (slash < 0) {
      if (blob === null) entries.delete(path);
      else entries.set(path, { mode: entries.get(path)?.mode ?? '100644', name: path, sha: blob });
      continue;
    }
    const folder = path.slice(0, slash);
    if (!folders.has(folder)) folders.set(folder, new Map());
    folders.get(folder)!.set(path.slice(slash + 1), blob);
  }
  for (const [name, inside] of folders) {
    const old = entries.get(name);
    const next = await changeTree(s, old?.mode === FOLDER ? old.sha : null, inside, made);
    if (next) entries.set(name, { mode: FOLDER, name, sha: next });
    else entries.delete(name);
  }
  if (entries.size === 0) return null;
  const list = [...entries.values()];
  const data = writeTree(list);
  const tree: GitObject = { sha: await objectSha('tree', data), kind: 'tree', data };
  made.push(tree);
  s.trees.set(tree.sha, list);
  return tree.sha;
}

export interface Person {
  name: string;
  email: string;
}

async function makeCommit(tree: string, parent: string | null, author: Person, message: string): Promise<GitObject> {
  const when = `${Math.floor(Date.now() / 1000)} +0000`;
  const data = bytesOf(
    [
      `tree ${tree}`,
      ...(parent ? [`parent ${parent}`] : []),
      `author ${author.name} <${author.email}> ${when}`,
      `committer Vault Colab <noreply@example.invalid> ${when}`,
      '',
      message,
      '',
    ].join('\n'),
  );
  return { sha: await objectSha('commit', data), kind: 'commit', data };
}

// ------------------------------------------------------------ the remote repo

export interface Update {
  ref: string;
  from: string;
  to: string;
}

/** The host did not accept the new position of a ref, for example because a different client pushed first. */
export class RejectedError extends Error {}

export class GitRemote {
  private readonly url: string;
  private readonly http: Http;
  private readonly auth: Record<string, string>;

  constructor(url: string, http: Http, login?: { username: string; token: string }) {
    this.url = url.replace(/\/+$/, '');
    this.http = http;
    const pair = login && concat([bytesOf(`${login.username}:${login.token}`)]);
    this.auth = pair ? { Authorization: `Basic ${btoa(String.fromCharCode(...pair))}` } : {};
  }

  private async request(path: string, headers: Record<string, string>, body?: Uint8Array<ArrayBuffer>) {
    const response = await this.http({
      url: `${this.url}/${path}`,
      method: body ? 'POST' : 'GET',
      headers: { ...this.auth, ...headers },
      body,
    });
    if (response.status !== 200) {
      throw new Error(
        `${path.split('?')[0]}: status ${response.status} ${decoder.decode(response.body.subarray(0, 200))}`,
      );
    }
    return response.body;
  }

  private uploadPack(command: string, args: readonly Uint8Array[]): Promise<Uint8Array<ArrayBuffer>> {
    return this.request(
      'git-upload-pack',
      {
        'Content-Type': 'application/x-git-upload-pack-request',
        Accept: 'application/x-git-upload-pack-result',
        'Git-Protocol': 'version=2',
      },
      concat([line(`command=${command}\n`), line(`${AGENT}\n`), line('object-format=sha1\n'), DELIM, ...args, FLUSH]),
    );
  }

  /** The functions of the host in protocol version 2, for example `fetch=shallow wait-for-done filter`. */
  async capabilities(): Promise<string[]> {
    const body = await this.request('info/refs?service=git-upload-pack', { 'Git-Protocol': 'version=2' });
    return [...packets(body)].flatMap((p) => (p ? [decoder.decode(p).trim()] : []));
  }

  async ref(name: string): Promise<string | null> {
    const body = await this.uploadPack('ls-refs', [line(`ref-prefix ${name}\n`)]);
    for (const p of packets(body)) {
      const [sha, ref] = p ? decoder.decode(p).trim().split(' ') : [];
      if (ref === name) return sha!;
    }
    return null;
  }

  /** Fetches objects. `filter` is, for example, `blob:none`. */
  async fetch(wants: readonly string[], options: { filter?: string; deepen?: number } = {}) {
    const body = await this.uploadPack('fetch', [
      line('no-progress\n'),
      line('ofs-delta\n'),
      ...wants.map((w) => line(`want ${w}\n`)),
      ...(options.deepen ? [line(`deepen ${options.deepen}\n`)] : []),
      ...(options.filter ? [line(`filter ${options.filter}\n`)] : []),
      line('done\n'),
    ]);
    const pack: Uint8Array[] = [];
    let inPack = false;
    for (const p of packets(body)) {
      if (!p) continue;
      if (inPack) {
        if (p[0] === 1) pack.push(p.subarray(1));
        if (p[0] === 3) throw new Error(`the host stopped: ${decoder.decode(p.subarray(1))}`);
        continue;
      }
      const text = decoder.decode(p);
      if (text.startsWith('ERR ')) throw new Error(text.trim());
      inPack = text === 'packfile\n';
    }
    return readPack(concat(pack));
  }

  /** The commit and all the folder lists of a branch, without the files. */
  async snapshot(ref: string): Promise<Snapshot> {
    const commit = await this.ref(ref);
    if (!commit) return { commit: null, tree: null, trees: new Map() };
    const objects = await this.fetch([commit], { deepen: 1, filter: 'blob:none' });
    const tree = /^tree ([0-9a-f]{40})/.exec(decoder.decode(objects.get(commit)!.data))![1]!;
    const trees = new Map<string, TreeEntry[]>();
    for (const o of objects.values()) if (o.kind === 'tree') trees.set(o.sha, parseTree(o.data));
    return { commit, tree, trees };
  }

  /** The contents of files. The host must permit a request for a blob, as GitHub does. */
  async blobs(shas: readonly string[]): Promise<Map<string, Uint8Array>> {
    const objects = await this.fetch(shas);
    return new Map([...objects].map(([sha, o]) => [sha, o.data]));
  }

  /** Moves refs, and sends the objects that the host does not have. Never with force. */
  async push(updates: readonly Update[], entries: readonly PackEntry[]): Promise<void> {
    const commands = updates.map((u, i) =>
      line(`${u.from} ${u.to} ${u.ref}${i === 0 ? `\0 report-status atomic ${AGENT}` : ''}`),
    );
    const onlyDeletes = updates.every((u) => u.to === ZERO);
    const body = await this.request(
      'git-receive-pack',
      { 'Content-Type': 'application/x-git-receive-pack-request', Accept: 'application/x-git-receive-pack-result' },
      concat([...commands, FLUSH, ...(onlyDeletes ? [] : [await buildPack(entries)])]),
    );
    const report = [...packets(body)].flatMap((p) => (p ? [decoder.decode(p).trim()] : []));
    if (report[0] !== 'unpack ok') throw new Error(`the host did not accept the pack: ${report.join('; ')}`);
    const rejected = report.filter((l) => l.startsWith('ng '));
    if (rejected.length > 0) throw new RejectedError(rejected.join('; '));
  }

  /**
   * Commits files to a branch. Content is bytes, null for a deletion, or the
   * sha of a blob that the host already has. Changes the snapshot to the new
   * commit.
   */
  async commit(
    s: Snapshot,
    ref: string,
    files: ReadonlyMap<string, Uint8Array | { sha: string } | null>,
    author: Person,
    message: string,
    /** The position of the ref on the host, if it is not the commit of the snapshot. */
    from: string | null = s.commit,
  ): Promise<string> {
    const made: GitObject[] = [];
    const changes = new Map<string, string | null>();
    for (const [path, content] of files) {
      if (content instanceof Uint8Array) {
        const blob: GitObject = { sha: await objectSha('blob', content), kind: 'blob', data: content };
        made.push(blob);
        changes.set(path, blob.sha);
      } else changes.set(path, content?.sha ?? null);
    }
    const tree = await changeTree(s, s.tree, changes, made);
    if (!tree) throw new Error('the commit has no files');
    const commit = await makeCommit(tree, s.commit, author, message);
    made.push(commit);
    await this.push([{ ref, from: from ?? ZERO, to: commit.sha }], made);
    s.commit = commit.sha;
    s.tree = tree;
    return commit.sha;
  }

  /**
   * Puts a large file on the host in requests of `pieceBytes`. Git has no
   * upload in pieces. But a push can contain the difference from an object that
   * the host has. Thus the first push contains the first piece as a file. Each
   * subsequent push contains "the previous file, and this piece after it". The
   * last file is the full file, with its usual sha.
   *
   * `ref` is a temporary branch, which keeps the last file on the host. The
   * caller deletes it after the commit that uses the file.
   */
  async pushInPieces(
    content: Uint8Array,
    pieceBytes: number,
    ref: string,
    progress: (done: number) => void = () => {},
  ): Promise<{ sha: string; commit: string; hashMs: number }> {
    // The sha of each part is necessary. The free bytes before the content are for the header of the object.
    const FREE = 32;
    const buffer = new Uint8Array(FREE + content.byteLength);
    buffer.set(content, FREE);
    let [before, commit, hashMs] = ['', '', 0];
    for (let at = 0; at < content.byteLength; at += pieceBytes) {
      const end = Math.min(content.byteLength, at + pieceBytes);
      const header = bytesOf(`blob ${end}\0`);
      buffer.set(header, FREE - header.byteLength);
      const from = performance.now();
      const sha = toHex(await sha1(buffer.subarray(FREE - header.byteLength, FREE + end)));
      hashMs += performance.now() - from;
      const piece = content.subarray(at, end);
      const entry: PackEntry = before ? { base: before, delta: appendDelta(at, piece) } : { kind: 'blob', data: piece };
      const tree = writeTree([{ mode: '100644', name: 'part', sha }]);
      const next = await makeCommit(
        await objectSha('tree', tree),
        commit || null,
        { name: 'Vault Colab', email: 'noreply@example.invalid' },
        'A part of a large file',
      );
      await this.push([{ ref, from: commit || ZERO, to: next.sha }], [entry, { kind: 'tree', data: tree }, next]);
      [before, commit] = [sha, next.sha];
      progress(end);
    }
    return { sha: before, commit, hashMs };
  }
}

/** For the speed test of the two zlib implementations. */
export const zlib = { deflate, inflate };
