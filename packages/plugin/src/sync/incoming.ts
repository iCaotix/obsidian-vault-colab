import { gitBlobSha } from '@vault-colab/shared';
import type { FileStore, LocalFile } from './types.ts';

// Downloads of large files on their way into the vault (design doc: Large
// files). The pieces go into the state folder of the plugin, which never syncs.
// A file moves into the vault only when it is complete and has the correct sha.
//
// The rename function of Obsidian does not replace files. Thus the path is
// empty for a moment during an update. If Obsidian closes at that moment, the
// next scan finds a deleted file and deletes it on all devices. To prevent
// this, a move record tells which move is in progress. Before each scan,
// `recover` completes or undoes that move. The code can stop after each step
// below, and incoming.test.ts does a test for each.

/** The contents of the move record. The code writes it before it changes files in the vault. */
interface Move {
  /** The mount path for the download. The folder of the mount can have a different name at the next start. */
  path: string;
  sha: string;
}

/** Records a download that is at its path. */
type Placed = (path: string, sha: string, stat: LocalFile) => Promise<void>;

export class Incoming {
  private readonly fs: FileStore;
  /** The folder of this mount for its downloads, with a slash at the end. */
  private readonly folder: string;
  /** The folder of the mount in the vault. */
  private readonly mountFolder: string;

  constructor(fs: FileStore, folder: string, mountFolder: string) {
    this.fs = fs;
    this.folder = folder;
    this.mountFolder = mountFolder;
  }

  private file = (sha: string) => `${this.folder}${sha}`;
  private note = (sha: string) => `${this.folder}${sha}.json`;
  private old = (sha: string) => `${this.folder}${sha}.old`;

  /**
   * The full blob, piece by piece, as `get` gives the pieces. It continues a
   * download that stopped. The sha is the sha of the data on the disk. Thus it
   * also shows if the data on the disk is correct. If the data is damaged, the
   * code downloads it one more time.
   */
  async download(sha: string, size: number, get: (offset: number) => Promise<Uint8Array>): Promise<void> {
    const file = this.file(sha);
    for (let attempt = 1; ; attempt++) {
      let have = (await this.fs.stat(file))?.size ?? 0;
      while (have < size) {
        const piece = await get(have);
        if (piece.byteLength === 0 || have + piece.byteLength > size)
          throw new Error('the length of a piece is incorrect');
        await this.fs.append(file, piece);
        have += piece.byteLength;
      }
      if (have === size && (await gitBlobSha(await this.fs.read(file))) === sha) return;
      await this.fs.remove(file);
      if (attempt === 2) throw new Error('the download was damaged two times');
    }
  }

  /**
   * Move a complete download to its path. `check` throws when the file at that
   * path is not the file to replace. Then nothing changes. `placed` records the
   * new file on the disk before the code removes the temporary files.
   */
  async place(sha: string, path: string, check: () => Promise<void>, placed: Placed): Promise<void> {
    const target = this.mountFolder + path;
    const note = new TextEncoder().encode(JSON.stringify({ path, sha } satisfies Move));
    // A stop left this file, but its path has a file again. Thus this file is not necessary.
    await this.fs.remove(this.old(sha));
    await this.fs.write(this.note(sha), note);
    try {
      await check();
      if (await this.fs.exists(target)) await this.fs.rename(target, this.old(sha));
      await this.fs.rename(this.file(sha), target);
    } catch (e) {
      await this.putBack(sha, target);
      await this.fs.remove(this.note(sha));
      throw e;
    }
    await placed(path, sha, (await this.fs.stat(target))!);
    await this.fs.remove(this.note(sha));
    await this.fs.remove(this.old(sha));
  }

  /** Put the old file back at its path, because the new file cannot go there. */
  private async putBack(sha: string, target: string): Promise<void> {
    if ((await this.fs.exists(this.old(sha))) && !(await this.fs.exists(target))) {
      await this.fs.rename(this.old(sha), target);
    }
  }

  /**
   * Complete or undo a move that a stop interrupted. Use this before each scan.
   * `placed` records the downloads that are at their path, the same as in
   * `place`.
   */
  async recover(placed: Placed): Promise<void> {
    for (const { path: notePath } of await this.fs.list(this.folder)) {
      if (!notePath.endsWith('.json')) continue;
      const move = readMove(await this.fs.read(notePath));
      if (move) {
        const { path, sha } = move;
        const target = this.mountFolder + path;
        if (!(await this.fs.exists(target)) && (await this.fs.exists(this.file(sha)))) {
          // If the system rejects a name, the old file comes back, if there is one.
          await this.fs.rename(this.file(sha), target).catch(() => undefined);
        }
        await this.putBack(sha, target);
        // The download still waits, and there is a file at the path. The code stopped before it moved files.
        if (!(await this.fs.exists(this.file(sha)))) {
          const stat = await this.fs.stat(target);
          // The file has new edits, or it is the old file again. Then it is not the download.
          if (stat && (await gitBlobSha(await this.fs.read(target))) === sha) await placed(path, sha, stat);
        }
      }
      await this.fs.remove(notePath);
    }
  }

  /** Use this after a sync that received all the files. The files that are still here are not necessary. */
  async clear(): Promise<void> {
    const folder = this.folder.replace(/\/$/, '');
    if (await this.fs.exists(folder)) await this.fs.removeFolder(folder);
  }
}

/** Null for an incomplete move record. The code stopped while it wrote the record. Thus no file moved. */
function readMove(bytes: Uint8Array): Move | null {
  try {
    const { path, sha } = JSON.parse(new TextDecoder().decode(bytes)) as Partial<Move>;
    return typeof path === 'string' && typeof sha === 'string' ? { path, sha } : null;
  } catch {
    return null;
  }
}
