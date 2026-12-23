import { randomBytes } from 'node:crypto';
import { type FileHandle, mkdir, open, readdir, rm, stat, truncate } from 'node:fs/promises';
import { join } from 'node:path';
import { type AdminSnapshotInfo, LIMITS, SNAPSHOT_ID, type SnapshotInfo } from '@vault-collab/shared';
import type { Db } from './db.ts';
import { badRequest, conflict, HttpError, notFound } from './errors.ts';
import { KeyedMutex } from './git/commit.ts';
import { mib } from './http/context.ts';
import type { SnapshotRow } from './store/rows.ts';
import {
  completeSnapshots,
  deleteSnapshotRow,
  insertSnapshot,
  setSnapshotReceived,
  snapshotById,
  snapshotBytesOf,
  snapshotReceipts,
  staleSnapshotIds,
} from './store/snapshots.ts';
import { discard, UPLOAD_TTL_MS, writePiece } from './uploads.ts';

// The encrypted files of web pages (docs/design/web-pages.md). The service
// cannot read them. A device sends a file in pieces, as a large file
// (docs/design/large-files.md). A snapshot is readable only when all its bytes
// are here.

export interface SnapshotLimits {
  maxBytes: number;
  quotaBytes: number;
}

const info = (r: SnapshotRow): SnapshotInfo => ({
  id: r.id,
  size_bytes: r.size_bytes,
  created_at: r.created_at,
  expires_at: r.expires_at,
});

export class Snapshots {
  private readonly db: Db;
  readonly dir: string;
  private readonly now: () => number;
  /** One piece of a snapshot at a time. */
  private readonly mutex = new KeyedMutex();

  constructor(db: Db, dir: string, now: () => number = Date.now) {
    this.db = db;
    this.dir = dir;
    this.now = now;
  }

  private iso(offsetMs = 0): string {
    return new Date(this.now() + offsetMs).toISOString();
  }

  /** A new snapshot without bytes. Unfinished snapshots count in the quota until the sweep removes them. */
  create(userId: number, size: number, expiresDays: number | null, limits: SnapshotLimits): SnapshotInfo {
    if (limits.quotaBytes === 0) throw new HttpError(403, 'pages_off', 'web pages are off on this service');
    if (size > limits.maxBytes) {
      throw new HttpError(413, 'snapshot_too_large', `a web page can have a maximum of ${mib(limits.maxBytes)}`);
    }
    return this.db.tx(() => {
      if (snapshotBytesOf(this.db, userId) + size > limits.quotaBytes) {
        throw conflict(
          'snapshot_quota',
          `your web pages can have a maximum of ${mib(limits.quotaBytes)} together. Delete some of them first`,
        );
      }
      // One time for the two values. Thus the end is exactly the number of days after the start.
      const at = this.now();
      const row: SnapshotRow = {
        id: randomBytes(16).toString('base64url'),
        user_id: userId,
        size_bytes: size,
        received_bytes: 0,
        created_at: new Date(at).toISOString(),
        expires_at: expiresDays === null ? null : new Date(at + expiresDays * 86_400_000).toISOString(),
      };
      insertSnapshot(this.db, row);
      return info(row);
    });
  }

  /**
   * Appends one piece. If a piece does not start where the last one ended, the
   * service rejects it and gives the correct position. Thus a device can
   * continue after a lost answer.
   */
  receive(id: string, userId: number, offset: number, body: AsyncIterable<Uint8Array> | null): Promise<number> {
    return this.mutex.run(id, async () => {
      const row = SNAPSHOT_ID.test(id) ? this.row(id) : undefined;
      if (!row || row.user_id !== userId || this.expired(row)) {
        await discard(body);
        throw notFound();
      }
      const received = row.received_bytes;
      if (offset !== received) {
        await discard(body);
        throw conflict('upload_offset', `the next piece starts at ${received}`, { received });
      }
      if (received === row.size_bytes) {
        await discard(body);
        return received;
      }
      await mkdir(this.dir, { recursive: true });
      const file = join(this.dir, id);
      try {
        const bytes = await writePiece(file, received, body, Math.min(LIMITS.pieceBytes, row.size_bytes - received));
        if (bytes === 0) throw badRequest('the piece is empty');
        setSnapshotReceived(this.db, id, received + bytes);
        return received + bytes;
      } catch (e) {
        // The next piece overwrites the bytes of this piece if this fails.
        if (received === 0) await rm(file, { force: true }).catch(() => undefined);
        else await truncate(file, received).catch(() => undefined);
        throw e;
      }
    });
  }

  /** The complete snapshots of the user, the newest first. */
  of(userId: number): SnapshotInfo[] {
    return completeSnapshots(this.db, this.iso(), userId).map(info);
  }

  /** For the admin page. */
  all(): AdminSnapshotInfo[] {
    return completeSnapshots(this.db, this.iso(), null).map((r) => ({ ...info(r), username: r.username }));
  }

  /**
   * The user of the snapshot, or null for any user (the admin). Returns false if
   * there is no such snapshot. Without its row, nobody can read the file. If the
   * file stays, the sweep tries again and logs the error.
   */
  async delete(id: string, userId: number | null): Promise<boolean> {
    const row = SNAPSHOT_ID.test(id) ? this.row(id) : undefined;
    if (!row || (userId !== null && row.user_id !== userId)) return false;
    deleteSnapshotRow(this.db, id);
    await rm(join(this.dir, id), { force: true }).catch(() => undefined);
    return true;
  }

  /** True for a complete snapshot that is not expired, with a file of its full size. */
  async readable(id: string): Promise<boolean> {
    const row = this.complete(id);
    if (!row) return false;
    try {
      const s = await stat(join(this.dir, id));
      return s.isFile() && s.size === row.size_bytes;
    } catch {
      return false;
    }
  }

  /**
   * The open file of a readable snapshot, or null. The caller closes it. The
   * file is open before the answer starts. Thus a file that the sweep or a
   * delete removes at the same time does not break an answer with status 200.
   */
  async open(id: string): Promise<{ handle: FileHandle; size: number } | null> {
    const row = this.complete(id);
    if (!row) return null;
    let handle: FileHandle;
    try {
      handle = await open(join(this.dir, id), 'r');
    } catch {
      return null;
    }
    try {
      const s = await handle.stat();
      if (s.isFile() && s.size === row.size_bytes) return { handle, size: row.size_bytes };
    } catch {
      // as for a file of a different size
    }
    await handle.close().catch(() => undefined);
    return null;
  }

  /**
   * Deletes expired snapshots, unfinished snapshots after the time of an
   * upload, files without a row (for example of a deleted account), and rows
   * with bytes but without a file. The backups do not contain the files. Thus a
   * restored database can have rows without files.
   */
  async sweep(): Promise<void> {
    for (const id of staleSnapshotIds(this.db, this.iso(), this.iso(-UPLOAD_TTL_MS))) await this.delete(id, null);
    // The rows before the files: an upload writes its file before its row has bytes.
    const rows = snapshotReceipts(this.db);
    const files = new Set(await readdir(this.dir).catch(() => [] as string[]));
    for (const row of rows) if (row.received_bytes > 0 && !files.has(row.id)) await this.delete(row.id, null);
    // One file that cannot be removed must not stop the others. The caller logs the first error.
    let failure: unknown = null;
    for (const name of files) {
      if (this.row(name)) continue;
      await rm(join(this.dir, name), { force: true, recursive: true }).catch((e: unknown) => {
        failure ??= e;
      });
    }
    if (failure) throw failure;
  }

  private row(id: string): SnapshotRow | undefined {
    return snapshotById(this.db, id);
  }

  private complete(id: string): SnapshotRow | undefined {
    const row = SNAPSHOT_ID.test(id) ? this.row(id) : undefined;
    return row && row.received_bytes === row.size_bytes && !this.expired(row) ? row : undefined;
  }

  private expired(row: SnapshotRow): boolean {
    return row.expires_at !== null && row.expires_at <= this.iso();
  }
}
