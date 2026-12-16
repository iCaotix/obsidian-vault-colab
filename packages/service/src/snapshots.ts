import { randomBytes } from 'node:crypto';
import { mkdir, readdir, rm, stat, truncate } from 'node:fs/promises';
import { join } from 'node:path';
import { type AdminSnapshotInfo, LIMITS, SNAPSHOT_ID, type SnapshotInfo } from '@vault-colab/shared';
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
import { append, discard, UPLOAD_TTL_MS } from './uploads.ts';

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
      const row: SnapshotRow = {
        id: randomBytes(16).toString('base64url'),
        user_id: userId,
        size_bytes: size,
        received_bytes: 0,
        created_at: this.iso(),
        expires_at: expiresDays === null ? null : this.iso(expiresDays * 86_400_000),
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
        const bytes = await append(file, body, Math.min(LIMITS.pieceBytes, row.size_bytes - received));
        if (bytes === 0) throw badRequest('the piece is empty');
        setSnapshotReceived(this.db, id, received + bytes);
        return received + bytes;
      } catch (e) {
        // Thus `received_bytes` stays correct.
        if (received === 0) await rm(file, { force: true });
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

  /** The user of the snapshot, or null for any user (the admin). Returns false if there is no such snapshot. */
  async delete(id: string, userId: number | null): Promise<boolean> {
    const row = SNAPSHOT_ID.test(id) ? this.row(id) : undefined;
    if (!row || (userId !== null && row.user_id !== userId)) return false;
    deleteSnapshotRow(this.db, id);
    await rm(join(this.dir, id), { force: true });
    return true;
  }

  /** The file of a complete snapshot that is not expired, or null. */
  async readable(id: string): Promise<{ file: string; size: number } | null> {
    const row = SNAPSHOT_ID.test(id) ? this.row(id) : undefined;
    if (!row || row.received_bytes !== row.size_bytes || this.expired(row)) return null;
    const file = join(this.dir, id);
    try {
      return { file, size: (await stat(file)).size };
    } catch {
      return null;
    }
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
    for (const name of files) if (!this.row(name)) await rm(join(this.dir, name), { force: true, recursive: true });
  }

  private row(id: string): SnapshotRow | undefined {
    return snapshotById(this.db, id);
  }

  private expired(row: SnapshotRow): boolean {
    return row.expires_at !== null && row.expires_at <= this.iso();
  }
}
