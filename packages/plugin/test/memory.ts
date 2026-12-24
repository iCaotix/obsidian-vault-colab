import { randomBytes } from 'node:crypto';
import type { FileStore, LocalFile, MountState, StateStore } from '../src/sync/types.ts';

export const random = (size: number) => new Uint8Array(randomBytes(size));
export const same = (a: Uint8Array | undefined, b: Uint8Array) =>
  a !== undefined && Buffer.from(a).equals(Buffer.from(b));

let clock = 1_000;

export class MemoryFiles implements FileStore {
  readonly files = new Map<string, { data: Uint8Array; mtime: number }>();
  /** The paths that went to the trash, in their sequence. */
  readonly trashed: string[] = [];

  set(path: string, text: string, mtime = clock++): void {
    this.files.set(path, { data: new TextEncoder().encode(text), mtime });
  }

  text(path: string): string | undefined {
    const f = this.files.get(path);
    return f ? new TextDecoder().decode(f.data) : undefined;
  }

  paths(): string[] {
    return [...this.files.keys()].sort();
  }

  async list(folder: string): Promise<LocalFile[]> {
    return [...this.files.entries()]
      .filter(([p]) => p.startsWith(folder))
      .map(([path, f]) => ({ path, size: f.data.byteLength, mtime: f.mtime }));
  }

  async stat(path: string): Promise<LocalFile | null> {
    const f = this.files.get(path);
    return f ? { path, size: f.data.byteLength, mtime: f.mtime } : null;
  }

  async read(path: string): Promise<Uint8Array> {
    const f = this.files.get(path);
    if (!f) throw new Error(`no such file ${path}`);
    return f.data;
  }

  async write(path: string, data: Uint8Array, mtime = clock++): Promise<LocalFile> {
    const f = { data: new Uint8Array(data), mtime };
    this.files.set(path, f);
    return { path, size: data.byteLength, mtime: f.mtime };
  }

  async remove(path: string): Promise<void> {
    this.files.delete(path);
  }

  async trash(path: string): Promise<void> {
    if (!this.files.delete(path)) return;
    this.trashed.push(path);
  }

  async append(path: string, data: Uint8Array, mtime?: number): Promise<void> {
    await this.write(path, Buffer.concat([this.files.get(path)?.data ?? new Uint8Array(), data]), mtime);
  }

  async copy(from: string, to: string): Promise<LocalFile> {
    if (this.files.has(to)) throw new Error('Destination file already exists!');
    return this.write(to, await this.read(from));
  }

  async rename(from: string, to: string): Promise<void> {
    // The same as the adapter of Obsidian on all platforms.
    if (this.files.has(to)) throw new Error('Destination file already exists!');
    for (const [p, f] of [...this.files.entries()]) {
      if (p === from || p.startsWith(`${from}/`)) {
        this.files.delete(p);
        this.files.set(to + p.slice(from.length), f);
      }
    }
  }

  async removeFolder(folder: string): Promise<void> {
    for (const p of [...this.files.keys()]) if (p.startsWith(`${folder}/`)) this.files.delete(p);
  }

  /** Here, there are no empty folders, because a folder exists only through its files. */
  async removeEmptyFolder(): Promise<{ removed: string[]; gone: boolean }> {
    return { removed: [], gone: false };
  }

  async exists(path: string): Promise<boolean> {
    return this.files.has(path) || [...this.files.keys()].some((p) => p.startsWith(`${path}/`));
  }
}

export class MemoryState implements StateStore {
  readonly mounts = new Map<number, MountState>();
  readonly bases = new Map<string, Uint8Array>();

  async load(id: number): Promise<MountState | null> {
    const s = this.mounts.get(id);
    return s ? structuredClone(s) : null;
  }

  async save(id: number, state: MountState): Promise<void> {
    this.mounts.set(id, structuredClone(state));
  }

  async clear(id: number): Promise<void> {
    this.mounts.delete(id);
  }

  async readBase(sha: string): Promise<Uint8Array | null> {
    return this.bases.get(sha) ?? null;
  }

  async writeBase(sha: string, data: Uint8Array): Promise<void> {
    this.bases.set(sha, data);
  }

  async gcBase(keep: ReadonlySet<string>): Promise<void> {
    for (const sha of [...this.bases.keys()]) if (!keep.has(sha)) this.bases.delete(sha);
  }
}
