// A DataAdapter on real disk with the semantics the plugin relies on from
// Obsidian's desktop adapter: vault paths without a leading slash, "/" for
// the root, hidden folders listed, and a mkdir that does NOT create parents.
// Where it looks wrong, it may be Obsidian that is: before changing it, try
// the same call in the real app, or the tests pass for code that fails there.
import { constants, existsSync } from 'node:fs';
import { appendFile, copyFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { DataAdapter } from 'obsidian';

export function diskAdapter(root: string): DataAdapter {
  const abs = (p: string) => join(root, p === '/' ? '' : p);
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
    async writeBinary(path: string, data: ArrayBuffer) {
      await writeFile(abs(path), new Uint8Array(data));
    },
    async mkdir(path: string) {
      await mkdir(abs(path));
    },
    async remove(path: string) {
      await rm(abs(path));
    },
    async rmdir(path: string, recursive: boolean) {
      // As Obsidian does on desktop (1.15.1): without `recursive` it fails for every folder, an empty one too.
      await rm(abs(path), { recursive });
    },
    async rename(from: string, to: string) {
      if (existsSync(abs(to))) throw new Error('Destination file already exists!');
      await rename(abs(from), abs(to));
    },
    async copy(from: string, to: string) {
      await copyFile(abs(from), abs(to), constants.COPYFILE_EXCL);
    },
    async appendBinary(path: string, data: ArrayBuffer) {
      await appendFile(abs(path), new Uint8Array(data));
    },
  };
  return adapter as unknown as DataAdapter;
}
