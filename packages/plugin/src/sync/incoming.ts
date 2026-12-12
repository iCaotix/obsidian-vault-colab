import { gitBlobSha } from '@vault-colab/shared';
import type { FileStore, LocalFile } from './types.ts';

// Downloads of large files on their way into the vault (design doc: Large
// files). The pieces gather in the plugin's state folder, which never syncs;
// only a file that is whole and has the right sha moves into the vault.
//
// Obsidian's rename replaces no file, so an update leaves its path empty for a
// moment. Obsidian closed right then, the next scan would see a deleted file,
// and delete it on every device. So a note says what is under way, and
// `recover` finishes or undoes it before any scan. Every step below may be
// the last one; incoming.test.ts stops after each.

/** What the note says, written before anything in the vault is touched. */
interface Move {
  /** Mount path the download goes to: the mount's folder may have another name by the next start. */
  path: string;
  sha: string;
}

/** Records a download that is in its place. */
type Placed = (path: string, sha: string, stat: LocalFile) => Promise<void>;

export class Incoming {
  private readonly fs: FileStore;
  /** A mount's own folder for its downloads, ending in a slash. */
  private readonly folder: string;
  /** The mount's folder in the vault. */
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
   * The whole of a blob, piece by piece, as `get` answers them; goes on after
   * one that broke off. The sha is taken from what is on disk, so it also
   * tells whether the writing went well. Damaged, it is fetched once more.
   */
  async download(sha: string, size: number, get: (offset: number) => Promise<Uint8Array>): Promise<void> {
    const file = this.file(sha);
    for (let attempt = 1; ; attempt++) {
      let have = (await this.fs.stat(file))?.size ?? 0;
      while (have < size) {
        const piece = await get(have);
        if (piece.byteLength === 0 || have + piece.byteLength > size) throw new Error('a piece has the wrong length');
        await this.fs.append(file, piece);
        have += piece.byteLength;
      }
      if (have === size && (await gitBlobSha(await this.fs.read(file))) === sha) return;
      await this.fs.remove(file);
      if (attempt === 2) throw new Error('the download arrived damaged, twice');
    }
  }

  /**
   * Move a finished download to its path. `check` throws when the file there
   * is no longer the one to replace; nothing is touched then. `placed` records
   * the new file, on disk, before the traces go.
   */
  async place(sha: string, path: string, check: () => Promise<void>, placed: Placed): Promise<void> {
    const target = this.mountFolder + path;
    const note = new TextEncoder().encode(JSON.stringify({ path, sha } satisfies Move));
    // Left by a stop, its path has a file again: in the way, and of no more use.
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

  /** The old file at its path again, where the new one could not take it. */
  private async putBack(sha: string, target: string): Promise<void> {
    if ((await this.fs.exists(this.old(sha))) && !(await this.fs.exists(target))) {
      await this.fs.rename(this.old(sha), target);
    }
  }

  /**
   * Finish or undo what a stop cut short; before every scan. `placed` records
   * the downloads that are in their place, as it does in `place`.
   */
  async recover(placed: Placed): Promise<void> {
    for (const { path: notePath } of await this.fs.list(this.folder)) {
      if (!notePath.endsWith('.json')) continue;
      const move = readMove(await this.fs.read(notePath));
      if (move) {
        const { path, sha } = move;
        const target = this.mountFolder + path;
        if (!(await this.fs.exists(target)) && (await this.fs.exists(this.file(sha)))) {
          // A name this system refuses: the old file, if there is one, then comes back.
          await this.fs.rename(this.file(sha), target).catch(() => undefined);
        }
        await this.putBack(sha, target);
        // Still waiting, with a file at the path: it stopped before anything moved.
        if (!(await this.fs.exists(this.file(sha)))) {
          const stat = await this.fs.stat(target);
          // Edited since, or the old one again: then it is no download.
          if (stat && (await gitBlobSha(await this.fs.read(target))) === sha) await placed(path, sha, stat);
        }
      }
      await this.fs.remove(notePath);
    }
  }

  /** After a sync that got everything: what is left here, nobody wants any more. */
  async clear(): Promise<void> {
    const folder = this.folder.replace(/\/$/, '');
    if (await this.fs.exists(folder)) await this.fs.removeFolder(folder);
  }
}

/** Null for a note that a stop cut short: it was still being written, so nothing had moved. */
function readMove(bytes: Uint8Array): Move | null {
  try {
    const { path, sha } = JSON.parse(new TextDecoder().decode(bytes)) as Partial<Move>;
    return typeof path === 'string' && typeof sha === 'string' ? { path, sha } : null;
  } catch {
    return null;
  }
}
