// Operates as the desktop adapter of Obsidian does. Vault paths have no slash at
// the start, "/" is the root, lists include hidden folders, and mkdir does NOT
// make parent folders. If a function here looks incorrect, the cause can be
// Obsidian. Before you change it, do the same call in the real app. If you do
// not, the tests can be successful for code that is incorrect in the app.
import { constants, existsSync } from 'node:fs';
import { appendFile, copyFile, mkdir, readdir, readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { DataAdapter, DataWriteOptions } from 'obsidian';

export function diskAdapter(root: string): DataAdapter {
  const abs = (p: string) => join(root, p === '/' ? '' : p);
  const setTime = async (path: string, options?: DataWriteOptions) => {
    if (options?.mtime) await utimes(abs(path), new Date(), new Date(options.mtime));
  };
  const adapter = {
    async list(path: string) {
      const dir = path === '/' ? '' : path;
      const entries = await readdir(abs(dir), { withFileTypes: true });
      const full = (name: string) => (dir === '' ? name : `${dir}/${name}`);
      return {
        files: entries.filter((e) => e.isFile()).map((e) => full(e.name)),
        folders: entries.filter((e) => e.isDirectory()).map((e) => full(e.name)),
      };
    },
    async stat(path: string) {
      try {
        const s = await stat(abs(path));
        return {
          type: s.isDirectory() ? 'folder' : 'file',
          ctime: s.ctimeMs,
          mtime: Math.floor(s.mtimeMs),
          size: s.size,
        };
      } catch {
        return null;
      }
    },
    async exists(path: string) {
      return existsSync(abs(path));
    },
    async read(path: string) {
      return readFile(abs(path), 'utf8');
    },
    async readBinary(path: string) {
      const b = await readFile(abs(path));
      return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
    },
    async write(path: string, data: string) {
      await writeFile(abs(path), data);
    },
    async writeBinary(path: string, data: ArrayBuffer, options?: DataWriteOptions) {
      await writeFile(abs(path), new Uint8Array(data));
      await setTime(path, options);
    },
    async mkdir(path: string) {
      await mkdir(abs(path));
    },
    async remove(path: string) {
      await rm(abs(path));
    },
    /** There is no trash of the system in the tests. */
    async trashSystem() {
      return false;
    },
    /** The same as Obsidian: the file moves into .trash at the root of the vault. */
    async trashLocal(path: string) {
      const name = path.slice(path.lastIndexOf('/') + 1);
      let target = `.trash/${name}`;
      for (let i = 2; existsSync(abs(target)); i++) target = `.trash/${name.replace(/(\.[^.]*)?$/, ` ${i}$1`)}`;
      await mkdir(abs('.trash'), { recursive: true });
      await rename(abs(path), abs(target));
    },
    async rmdir(path: string, recursive: boolean) {
      // The same as Obsidian on desktop: without `recursive`, this gives an error
      // for all folders, also for empty ones.
      await rm(abs(path), { recursive });
    },
    async rename(from: string, to: string) {
      if (existsSync(abs(to))) throw new Error('Destination file already exists!');
      await rename(abs(from), abs(to));
    },
    async copy(from: string, to: string) {
      await copyFile(abs(from), abs(to), constants.COPYFILE_EXCL);
    },
    async appendBinary(path: string, data: ArrayBuffer, options?: DataWriteOptions) {
      await appendFile(abs(path), new Uint8Array(data));
      await setTime(path, options);
    },
  };
  return adapter as unknown as DataAdapter;
}
