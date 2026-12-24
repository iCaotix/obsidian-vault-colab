import { type DataAdapter, type DataWriteOptions, requestUrl } from 'obsidian';
import type { HttpRequest, HttpResponse, Transport } from '../api.ts';
import type { FileStore, LocalFile, MountState, StateStore } from '../sync/types.ts';

const strip = (p: string) => p.replace(/^\/+/, '');

function parent(path: string): string {
  const i = path.lastIndexOf('/');
  return i === -1 ? '' : path.slice(0, i);
}

const toArrayBuffer = (data: Uint8Array): ArrayBuffer =>
  data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;

const dated = (mtime?: number): DataWriteOptions | undefined => (mtime === undefined ? undefined : { mtime });

/**
 * Uses the DataAdapter of Obsidian and not the Vault API, because the Vault API
 * hides folders with a dot, for example .obsidian/.
 */
export class AdapterFiles implements FileStore {
  private readonly adapter: DataAdapter;

  constructor(adapter: DataAdapter) {
    this.adapter = adapter;
  }

  async list(folder: string, failed?: (path: string) => void): Promise<LocalFile[]> {
    const out: LocalFile[] = [];
    const listing = (dir: string) => this.adapter.list(dir === '' ? '/' : dir.replace(/\/$/, ''));
    const walk = async (dir: string) => {
      let entries: Awaited<ReturnType<DataAdapter['list']>>;
      try {
        entries = await listing(dir);
      } catch (e) {
        // Without the first list, all the files look deleted.
        if (!failed || dir === folder) throw e;
        if (await this.adapter.exists(dir)) failed(dir);
        return;
      }
      for (const file of entries.files) {
        const path = strip(file);
        const st = await this.adapter.stat(path).catch(() => null);
        if (st?.type === 'file') out.push({ path, size: st.size, mtime: st.mtime });
        else if (!st && failed && (await this.adapter.exists(path))) failed(path);
      }
      for (const sub of entries.folders) await walk(strip(sub));
    };
    if (folder === '' || (await this.adapter.exists(folder.replace(/\/$/, '')))) await walk(folder);
    return out;
  }

  async stat(path: string): Promise<LocalFile | null> {
    const st = await this.adapter.stat(path);
    return st?.type === 'file' ? { path, size: st.size, mtime: st.mtime } : null;
  }

  async read(path: string): Promise<Uint8Array> {
    return new Uint8Array(await this.adapter.readBinary(path));
  }

  async write(path: string, data: Uint8Array, mtime?: number): Promise<LocalFile> {
    await this.ensureFolder(parent(path));
    await this.adapter.writeBinary(path, toArrayBuffer(data), dated(mtime));
    const st = await this.stat(path);
    if (!st) throw new Error(`the write did not make ${path}`);
    return st;
  }

  /** The documentation does not tell that mkdir is recursive. Thus make each missing level. */
  private async ensureFolder(folder: string): Promise<void> {
    if (folder === '' || (await this.adapter.exists(folder))) return;
    await this.ensureFolder(parent(folder));
    await this.adapter.mkdir(folder);
  }

  async remove(path: string): Promise<void> {
    if (await this.adapter.exists(path)) await this.adapter.remove(path);
  }

  async trash(path: string): Promise<void> {
    if (!(await this.adapter.exists(path))) return;
    if (!(await this.adapter.trashSystem(path))) await this.adapter.trashLocal(path);
  }

  async append(path: string, data: Uint8Array, mtime?: number): Promise<void> {
    if (await this.adapter.exists(path)) await this.adapter.appendBinary(path, toArrayBuffer(data), dated(mtime));
    else await this.write(path, data, mtime);
  }

  async copy(from: string, to: string): Promise<LocalFile> {
    await this.ensureFolder(parent(to));
    await this.adapter.copy(from, to);
    return (await this.stat(to))!;
  }

  async rename(from: string, to: string): Promise<void> {
    await this.ensureFolder(parent(to));
    await this.adapter.rename(from, to);
  }

  async removeFolder(folder: string): Promise<void> {
    if (await this.adapter.exists(folder)) await this.adapter.rmdir(folder, true);
  }

  async removeEmptyFolder(
    folder: string,
    excluded: (path: string) => boolean,
  ): Promise<{ removed: string[]; gone: boolean }> {
    const removed: string[] = [];
    /** The subfolders, or null if the folder contains a file. */
    const subfolders = async (dir: string): Promise<string[] | null> => {
      const { files, folders } = await this.adapter.list(dir);
      return files.some((f) => !f.endsWith('/.DS_Store')) ? null : folders.map(strip);
    };
    try {
      if (!(await this.adapter.exists(folder))) return { removed, gone: true };
      // Examine all the subfolders before the first one is removed.
      const all = [folder];
      for (const dir of all) {
        const subs = await subfolders(dir);
        if (!subs || subs.some(excluded)) return { removed, gone: false };
        all.push(...subs);
      }
      for (const dir of all.reverse()) {
        // A file can come after the first examination.
        if ((await subfolders(dir))?.length !== 0) return { removed, gone: false };
        // The folder is empty, but the recursive option is necessary. Without it,
        // the desktop adapter of Obsidian does not remove folders.
        await this.adapter.rmdir(dir, true);
        removed.push(dir);
      }
      return { removed, gone: true };
    } catch {
      // An empty folder that stays is not a reason to stop a sync.
      return { removed, gone: false };
    }
  }

  exists(path: string): Promise<boolean> {
    return this.adapter.exists(path);
  }
}

/** Null for text that is not a full state, for example because Obsidian stopped during its write. */
function parseState(text: string): MountState | null {
  try {
    const state = JSON.parse(text) as Partial<MountState> | null;
    return state && typeof state.files === 'object' && state.files !== null ? (state as MountState) : null;
  } catch {
    return null;
  }
}

/**
 * Uses `<plugin dir>/state/`, which never syncs. The state of a mount is there
 * two times: the last one and the one before. An older state is safe, because
 * the next sync records equal content as the base.
 */
export class AdapterState implements StateStore {
  private readonly adapter: DataAdapter;
  private readonly dir: string;
  private readonly lost: () => void;

  /** `lost` runs when the two files of a mount are damaged. The mount then has no state. */
  constructor(adapter: DataAdapter, pluginDir: string, lost: () => void = () => {}) {
    this.adapter = adapter;
    this.dir = `${pluginDir}/state`;
    this.lost = lost;
  }

  private mountFile(id: number) {
    return `${this.dir}/mount-${id}.json`;
  }

  private previousFile(id: number) {
    return `${this.dir}/mount-${id}.previous.json`;
  }

  private async removeFile(file: string): Promise<void> {
    if (await this.adapter.exists(file)) await this.adapter.remove(file);
  }

  private async ensure(dir: string): Promise<void> {
    if (await this.adapter.exists(dir)) return;
    await this.ensure(parent(dir));
    await this.adapter.mkdir(dir);
  }

  private tail: Promise<unknown> = Promise.resolve();

  /** A read during a write finds a file that is not complete. Thus only one of them runs at a time. */
  private alone<T>(work: () => Promise<T>): Promise<T> {
    const run = this.tail.then(work);
    this.tail = run.catch(() => {});
    return run;
  }

  load(id: number): Promise<MountState | null> {
    return this.alone(() => this.read(id));
  }

  save(id: number, state: MountState): Promise<void> {
    return this.alone(() => this.write(id, state));
  }

  private async read(id: number): Promise<MountState | null> {
    let damaged = false;
    for (const file of [this.mountFile(id), this.previousFile(id)]) {
      if (!(await this.adapter.exists(file))) continue;
      const state = parseState(await this.adapter.read(file));
      if (state) return state;
      damaged = true;
      // If it stays, the next save puts it in the place of the previous file.
      await this.adapter.remove(file);
    }
    if (damaged) this.lost();
    return null;
  }

  private async write(id: number, state: MountState): Promise<void> {
    await this.ensure(this.dir);
    const file = this.mountFile(id);
    // Between these steps, there is always one full file.
    if (await this.adapter.exists(file)) {
      await this.removeFile(this.previousFile(id));
      await this.adapter.rename(file, this.previousFile(id));
    }
    await this.adapter.write(file, JSON.stringify(state));
  }

  clear(id: number): Promise<void> {
    return this.alone(async () => {
      await this.removeFile(this.mountFile(id));
      await this.removeFile(this.previousFile(id));
    });
  }

  async forget(): Promise<void> {
    if (await this.adapter.exists(this.dir)) await this.adapter.rmdir(this.dir, true);
  }

  async readBase(sha: string): Promise<Uint8Array | null> {
    const file = `${this.dir}/base/${sha}`;
    if (!(await this.adapter.exists(file))) return null;
    return new Uint8Array(await this.adapter.readBinary(file));
  }

  async writeBase(sha: string, data: Uint8Array): Promise<void> {
    await this.ensure(`${this.dir}/base`);
    const file = `${this.dir}/base/${sha}`;
    if (!(await this.adapter.exists(file))) await this.adapter.writeBinary(file, toArrayBuffer(data));
  }

  async gcBase(keep: ReadonlySet<string>): Promise<void> {
    const dir = `${this.dir}/base`;
    if (!(await this.adapter.exists(dir))) return;
    for (const file of (await this.adapter.list(dir)).files) {
      const sha = file.slice(file.lastIndexOf('/') + 1);
      if (!keep.has(sha)) await this.adapter.remove(strip(file));
    }
  }
}

/** requestUrl of Obsidian operates on mobile and has no CORS limits. */
export const obsidianTransport: Transport = async (req: HttpRequest): Promise<HttpResponse> => {
  const params: Parameters<typeof requestUrl>[0] = {
    url: req.url,
    method: req.method,
    headers: req.headers,
    throw: false,
  };
  if (typeof req.body === 'string') {
    params.body = req.body;
    params.contentType = 'application/json';
  } else if (req.body !== undefined) {
    // requestUrl sends a full ArrayBuffer. If the view is only a part of a buffer, send a copy of that part.
    const b = req.body;
    params.body = b.byteOffset === 0 && b.byteLength === b.buffer.byteLength ? b.buffer : b.slice().buffer;
    params.contentType = 'application/octet-stream';
  }
  const res = await requestUrl(params);
  const headers = Object.fromEntries(Object.entries(res.headers).map(([name, value]) => [name.toLowerCase(), value]));
  return { status: res.status, bytes: new Uint8Array(res.arrayBuffer), headers };
};
