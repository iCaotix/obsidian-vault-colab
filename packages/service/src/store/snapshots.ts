import type { Db } from '../db.ts';
import type { SnapshotRow } from './rows.ts';

// Web pages (docs/design/web-pages.md). `now` is an ISO time: snapshots.ts can
// use a clock of its own in tests.

export const insertSnapshot = (db: Db, r: Omit<SnapshotRow, 'received_bytes' | 'updated_at' | 'received_at'>): void =>
  void db.run(
    `INSERT INTO snapshots (id, user_id, size_bytes, received_bytes, created_at, expires_at, replaces, share_enc, vault_id)
     VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?)`,
    r.id,
    r.user_id,
    r.size_bytes,
    r.created_at,
    r.expires_at,
    r.replaces,
    r.share_enc,
    r.vault_id,
  );

export const snapshotById = (db: Db, id: string): SnapshotRow | undefined =>
  db.get<SnapshotRow>('SELECT * FROM snapshots WHERE id = ?', id);

/** Also of the unfinished snapshots. `except` is the id of a snapshot that does not count. */
export const snapshotBytesOf = (db: Db, userId: number, except: string | null = null): number =>
  db.get<{ n: number | null }>(
    'SELECT SUM(size_bytes) AS n FROM snapshots WHERE user_id = ? AND id IS NOT ?',
    userId,
    except,
  )?.n ?? 0;

/** The same as snapshotBytesOf, for all the users with a snapshot. The largest number is first. */
export const snapshotUsage = (db: Db): { username: string; bytes: number }[] =>
  db.all<{ username: string; bytes: number }>(
    `SELECT u.username, SUM(s.size_bytes) AS bytes FROM snapshots s JOIN users u ON u.id = s.user_id
     GROUP BY u.id ORDER BY bytes DESC, u.username`,
  );

/** The updates in progress of a snapshot. */
export const snapshotUpdateIds = (db: Db, id: string): string[] =>
  db.all<{ id: string }>('SELECT id FROM snapshots WHERE replaces = ?', id).map((r) => r.id);

export const setSnapshotShare = (db: Db, id: string, shareEnc: Uint8Array, vaultId: number | null): void =>
  void db.run('UPDATE snapshots SET share_enc = ?, vault_id = ? WHERE id = ?', shareEnc, vaultId, id);

export const setSnapshotUpdated = (db: Db, id: string, size: number, at: string): void =>
  void db.run(
    'UPDATE snapshots SET size_bytes = ?, received_bytes = ?, updated_at = ? WHERE id = ?',
    size,
    size,
    at,
    id,
  );

export const setSnapshotReceived = (db: Db, id: string, bytes: number, at: string): void =>
  void db.run('UPDATE snapshots SET received_bytes = ?, received_at = ? WHERE id = ?', bytes, at, id);

/** Complete and not expired. The newest is first. */
export const completeSnapshots = (db: Db, now: string, userId: number | null): (SnapshotRow & { username: string })[] =>
  db.all<SnapshotRow & { username: string }>(
    `SELECT s.*, u.username FROM snapshots s JOIN users u ON u.id = s.user_id
     WHERE s.received_bytes = s.size_bytes AND (s.expires_at IS NULL OR s.expires_at > ?) AND (? IS NULL OR s.user_id = ?)
     ORDER BY s.created_at DESC, s.id`,
    now,
    userId,
    userId,
  );

export const deleteSnapshotRow = (db: Db, id: string): void => void db.run('DELETE FROM snapshots WHERE id = ?', id);

/** Expired, or unfinished and without a new piece after `unfinishedBefore`. */
export const staleSnapshotIds = (db: Db, now: string, unfinishedBefore: string): string[] =>
  db
    .all<{ id: string }>(
      `SELECT id FROM snapshots
       WHERE expires_at <= ? OR (received_bytes < size_bytes AND COALESCE(received_at, created_at) < ?)`,
      now,
      unfinishedBefore,
    )
    .map((r) => r.id);

export const snapshotReceipts = (db: Db): { id: string; received_bytes: number }[] =>
  db.all<{ id: string; received_bytes: number }>('SELECT id, received_bytes FROM snapshots');
