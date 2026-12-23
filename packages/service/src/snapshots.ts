import { randomBytes } from 'node:crypto';
import { renameSync } from 'node:fs';
import { type FileHandle, mkdir, open, readdir, rm, stat, truncate } from 'node:fs/promises';
import { join } from 'node:path';
import {
  type AdminSnapshotInfo,
  type AdminSnapshots,
  LIMITS,
  type OwnSnapshotInfo,
  SNAPSHOT_ID,
  type SnapshotInfo,
  type SnapshotShare,
} from '@vault-collab/shared';
import type { Db } from './db.ts';
import { badRequest, conflict, HttpError, notFound } from './errors.ts';
import { KeyedMutex } from './git/commit.ts';
import { mib } from './http/context.ts';
import { decryptSecret, encryptSecret } from './security.ts';
import type { SnapshotRow } from './store/rows.ts';
import {
  completeSnapshots,
  deleteSnapshotRow,
  insertSnapshot,
  setSnapshotReceived,
  setSnapshotShare,
  setSnapshotUpdated,
  snapshotById,
  snapshotBytesOf,
  snapshotReceipts,
  snapshotUpdateIds,
  snapshotUsage,
  staleSnapshotIds,
} from './store/snapshots.ts';
import { vaultOf } from './store/vaults.ts';
import { discard, UPLOAD_TTL_MS, writePiece } from './uploads.ts';

// The encrypted files of web pages (docs/design/web-pages.md). The service keeps
// their keys for the devices of the user, and never opens a file. A device sends a file in pieces, as a large file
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
  updated_at: r.updated_at,
  expires_at: r.expires_at,
});

export class Snapshots {
  private readonly db: Db;
  readonly dir: string;
  private readonly masterKey: Buffer;
  private readonly now: () => number;
  /** One piece of a snapshot at a time. */
  private readonly mutex = new KeyedMutex();
  /** The updates that are complete. A device that did not get the last answer asks again. */
  private readonly updated = new Map<string, { userId: number; size: number; until: number }>();

  constructor(db: Db, dir: string, masterKey: Buffer, now: () => number = Date.now) {
    this.db = db;
    this.dir = dir;
    this.masterKey = masterKey;
    this.now = now;
  }

  private iso(offsetMs = 0): string {
    return new Date(this.now() + offsetMs).toISOString();
  }

  /** A new snapshot without bytes. */
  create(
    userId: number,
    size: number,
    expiresDays: number | null,
    share: SnapshotShare,
    limits: SnapshotLimits,
  ): SnapshotInfo {
    return this.db.tx(() => {
      this.checkVault(userId, share);
      this.checkLimits(userId, size, limits, null);
      // One time for the two values. Thus the end is exactly the number of days after the start.
      const at = this.now();
      const expires = expiresDays === null ? null : at + expiresDays * 86_400_000;
      return this.insert(userId, size, at, expires, { share });
    });
  }

  /** For a new path after a rename, and for a key that only one device had. */
  setShare(id: string, userId: number, share: SnapshotShare): void {
    this.db.tx(() => {
      if (this.complete(id)?.user_id !== userId) throw notFound();
      this.checkVault(userId, share);
      setSnapshotShare(this.db, id, this.seal(share), share.vault_id);
    });
  }

  private checkVault(userId: number, share: SnapshotShare): void {
    if (share.vault_id !== null && !vaultOf(this.db, share.vault_id, userId)) throw notFound('vault_not_found');
  }

  private seal({ key, title, path }: SnapshotShare): Buffer {
    return encryptSecret(this.masterKey, JSON.stringify({ key, title, path }));
  }

  /** With a different master key, the user keeps the list and can delete the page. */
  private shareOf(row: SnapshotRow): SnapshotShare | null {
    if (!row.share_enc) return null;
    try {
      const sealed = JSON.parse(decryptSecret(this.masterKey, row.share_enc)) as Omit<SnapshotShare, 'vault_id'>;
      return { ...sealed, vault_id: row.vault_id };
    } catch {
      return null;
    }
  }

  /**
   * An update of a complete snapshot, without bytes. Readers get the old file
   * until the last piece is here. The time of deletion does not change. A new
   * update stops the updates of the same snapshot that are in progress.
   */
  async update(id: string, userId: number, size: number, limits: SnapshotLimits): Promise<SnapshotInfo> {
    const { stopped, made } = this.db.tx(() => {
      const page = this.complete(id);
      if (page?.user_id !== userId) throw notFound();
      const stopped = snapshotUpdateIds(this.db, id);
      for (const old of stopped) deleteSnapshotRow(this.db, old);
      this.checkLimits(userId, size, limits, id);
      const expires = page.expires_at === null ? null : Date.parse(page.expires_at);
      return { stopped, made: this.insert(userId, size, this.now(), expires, { replaces: id }) };
    });
    for (const old of stopped) await this.removeFile(old);
    return made;
  }

  /** Unfinished snapshots count in the quota until the sweep removes them. `replaced` does not count. */
  private checkLimits(userId: number, size: number, limits: SnapshotLimits, replaced: string | null): void {
    if (limits.quotaBytes === 0) throw new HttpError(403, 'pages_off', 'web pages are off on this service');
    if (size > limits.maxBytes) {
      throw new HttpError(413, 'snapshot_too_large', `a web page can have a maximum of ${mib(limits.maxBytes)}`);
    }
    if (snapshotBytesOf(this.db, userId, replaced) + size > limits.quotaBytes) {
      throw conflict(
        'snapshot_quota',
        `your web pages can have a maximum of ${mib(limits.quotaBytes)} together. Delete some of them first`,
      );
    }
  }

  private insert(
    userId: number,
    size: number,
    at: number,
    expires: number | null,
    of: { share: SnapshotShare } | { replaces: string },
  ): SnapshotInfo {
    const row: SnapshotRow = {
      id: randomBytes(16).toString('base64url'),
      user_id: userId,
      size_bytes: size,
      received_bytes: 0,
      created_at: new Date(at).toISOString(),
      expires_at: expires === null ? null : new Date(expires).toISOString(),
      updated_at: null,
      replaces: 'replaces' in of ? of.replaces : null,
      received_at: null,
      share_enc: 'share' in of ? this.seal(of.share) : null,
      vault_id: 'share' in of ? of.share.vault_id : null,
    };
    insertSnapshot(this.db, row);
    return info(row);
  }

  /**
   * Appends one piece. If a piece does not start where the last one ended, the
   * service rejects it and gives the correct position. Thus a device can
   * continue after a lost answer.
   */
  receive(id: string, userId: number, offset: number, body: AsyncIterable<Uint8Array> | null): Promise<number> {
    return this.mutex.run(id, async () => {
      const done = this.updated.get(id);
      if (done?.userId === userId) {
        await discard(body);
        if (offset === done.size) return done.size;
        throw conflict('upload_offset', `the next piece starts at ${done.size}`, { received: done.size });
      }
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
        if (row.replaces !== null && received + bytes === row.size_bytes) this.finishUpdate(row, row.replaces);
        else setSnapshotReceived(this.db, id, received + bytes, this.iso());
        return received + bytes;
      } catch (e) {
        // The next piece overwrites the bytes of this piece if this fails.
        if (received === 0) await rm(file, { force: true }).catch(() => undefined);
        else await truncate(file, received).catch(() => undefined);
        throw e;
      }
    });
  }

  /**
   * The snapshot gets the file and the size of its update. There is no `await`
   * between the two. Thus no request of this service sees only one of them.
   */
  private finishUpdate(update: SnapshotRow, id: string): void {
    this.db.tx(() => {
      // A delete during the piece removed the snapshot, or a newer update stopped this one.
      if (!this.row(update.id) || !this.complete(id)) throw notFound();
      deleteSnapshotRow(this.db, update.id);
      setSnapshotUpdated(this.db, id, update.size_bytes, this.iso());
      renameSync(join(this.dir, update.id), join(this.dir, id));
    });
    this.updated.set(update.id, {
      userId: update.user_id,
      size: update.size_bytes,
      until: this.now() + UPLOAD_TTL_MS,
    });
  }

  /** The complete snapshots of the user, the newest first. */
  of(userId: number): OwnSnapshotInfo[] {
    return completeSnapshots(this.db, this.iso(), userId).map((r) => ({ ...info(r), share: this.shareOf(r) }));
  }

  /** For the admin page. */
  all(): AdminSnapshotInfo[] {
    return completeSnapshots(this.db, this.iso(), null).map((r) => ({ ...info(r), username: r.username }));
  }

  /** For the admin page. */
  usage(): AdminSnapshots['usage'] {
    return snapshotUsage(this.db);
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
    await this.removeFile(id);
    return true;
  }

  private async removeFile(id: string): Promise<void> {
    await rm(join(this.dir, id), { force: true }).catch(() => undefined);
  }

  /** True for a complete snapshot that is not expired, with a file of its full size. */
  async readable(id: string): Promise<boolean> {
    return (await this.hasFile(id)) || this.hasFile(id);
  }

  /** False also if an update changed the size between the row and the file. Then a second call gives the result. */
  private async hasFile(id: string): Promise<boolean> {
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
    return (await this.openFile(id)) ?? this.openFile(id);
  }

  /** Null as for hasFile. */
  private async openFile(id: string): Promise<{ handle: FileHandle; size: number } | null> {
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
   * Deletes expired snapshots, unfinished snapshots that got no piece in the
   * time of an upload, files without a row (for example of a deleted account), and rows
   * with bytes but without a file. The backups do not contain the files. Thus a
   * restored database can have rows without files.
   */
  async sweep(): Promise<void> {
    for (const [id, done] of this.updated) if (done.until < this.now()) this.updated.delete(id);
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
