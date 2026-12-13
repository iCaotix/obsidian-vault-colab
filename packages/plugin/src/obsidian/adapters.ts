import { type DataAdapter, requestUrl } from 'obsidian';
import type { HttpRequest, HttpResponse, Transport } from '../api.ts';
import type { FileStore, LocalFile, MountState, StateStore } from '../sync/types.ts';

const strip = (p: string) => p.replace(/^\/+/, '');

function parent(path: string): string {
  const i = path.lastIndexOf('/');
  return i === -1 ? '' : path.slice(0, i);
}

const toArrayBuffer = (data: Uint8Array): ArrayBuffer =>
  data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;

/**
 * Reads and writes files through the DataAdapter of Obsidian and not through
 * the Vault API. The Vault API hides folders with a dot, for example .obsidian/
 * (design doc: Sync algorithm, step 1).
 */
export class AdapterFiles implements FileStore {
  private readonly adapter: DataAdapter;

  constructor(adapter: DataAdapter) {
    this.adapter = adapter;
  }

  async list(folder: string): Promise<LocalFile[]> {
    const out: LocalFile[] = [];
    const walk = async (dir: string) => {
      const listing = await this.adapter.list(dir === '' ? '/' : dir.replace(/\/$/, ''));
      for (const file of listing.files) {
        const path = strip(file);
        const st = await this.adapter.stat(path);
        if (st?.type === 'file') out.push({ path, size: st.size, mtime: st.mtime });
      }
      for (const sub of listing.folders) await walk(strip(sub));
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

  async write(path: string, data: Uint8Array): Promise<LocalFile> {
    await this.ensureFolder(parent(path));
    await this.adapter.writeBinary(path, toArrayBuffer(data));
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

  async append(path: string, data: Uint8Array): Promise<void> {
    if (await this.adapter.exists(path)) await this.adapter.appendBinary(path, toArrayBuffer(data));
    else await this.write(path, data);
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

  async removeEmptyFolder(folder: string): Promise<boolean> {
    try {
      const { files, folders } = await this.adapter.list(folder);
      if (folders.length > 0 || files.some((f) => !f.endsWith('/.DS_Store'))) return false;
      // The folder is empty, but the recursive option is necessary. Without it,
      // the desktop adapter of Obsidian does not remove folders.
      await this.adapter.rmdir(folder, true);
      return true;
    } catch {
      // An empty folder that stays is not a reason to stop a sync.
      return false;
    }
  }

  exists(path: string): Promise<boolean> {
    return this.adapter.exists(path);
  }
}

/** Mount state and base content in `<plugin dir>/state/`, which never syncs. */
export class AdapterState implements StateStore {
  private readonly adapter: DataAdapter;
  private readonly dir: string;

  constructor(adapter: DataAdapter, pluginDir: string) {
    this.adapter = adapter;
    this.dir = `${pluginDir}/state`;
  }

  private mountFile(id: number) {
    return `${this.dir}/mount-${id}.json`;
  }

  private async ensure(dir: string): Promise<void> {
    if (await this.adapter.exists(dir)) return;
    await this.ensure(parent(dir));
    await this.adapter.mkdir(dir);
  }

  async load(id: number): Promise<MountState | null> {
    const file = this.mountFile(id);
    if (!(await this.adapter.exists(file))) return null;
    return JSON.parse(await this.adapter.read(file)) as MountState;
  }

  async save(id: number, state: MountState): Promise<void> {
    await this.ensure(this.dir);
    await this.adapter.write(this.mountFile(id), JSON.stringify(state));
  }

  async clear(id: number): Promise<void> {
    const file = this.mountFile(id);
    if (await this.adapter.exists(file)) await this.adapter.remove(file);
  }

  /** True if a mount synced here before. */
  async any(): Promise<boolean> {
    if (!(await this.adapter.exists(this.dir))) return false;
    return (await this.adapter.list(this.dir)).files.some((f) => /\/mount-\d+\.json$/.test(f));
  }

  /** Delete all the data about all the mounts. A different vault then starts without old data. */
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

/** HTTP through requestUrl of Obsidian, which operates on mobile and has no CORS limits. */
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
  return { status: res.status, bytes: new Uint8Array(res.arrayBuffer) };
};
