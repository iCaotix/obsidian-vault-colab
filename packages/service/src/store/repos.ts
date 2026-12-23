import type { AutosaveMode, RepoState } from '@vault-collab/shared';
import { type Db, now } from '../db.ts';
import type { RepoRow } from './rows.ts';

export const repoById = (db: Db, id: number): RepoRow | undefined =>
  db.get<RepoRow>('SELECT * FROM repos WHERE id = ?', id);

export const allRepos = (db: Db): RepoRow[] => db.all<RepoRow>('SELECT * FROM repos ORDER BY id');

export const reposOwnedBy = (db: Db, userId: number): RepoRow[] =>
  db.all<RepoRow>(
    'SELECT r.* FROM repos r JOIN repo_owners o ON o.repo_id = r.id WHERE o.user_id = ? ORDER BY r.id',
    userId,
  );

/** The repos that are verified now or were verified at some time. */
export const verifiedRepoIds = (db: Db): number[] =>
  db.all<{ id: number }>("SELECT id FROM repos WHERE state != 'unverified'").map((r) => r.id);

export const insertRepo = (
  db: Db,
  r: {
    url: string;
    branch: string;
    authKind: RepoRow['auth_kind'];
    secret: Uint8Array | null;
    publicKey: string | null;
  },
): number =>
  db.run(
    'INSERT INTO repos (url, branch, auth_kind, secret_enc, public_key, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    r.url,
    r.branch,
    r.authKind,
    r.secret,
    r.publicKey,
    now(),
  ).id;

export const deleteRepo = (db: Db, id: number): void => void db.run('DELETE FROM repos WHERE id = ?', id);

/** Settings that are not given do not change. */
export function setRepoSettings(
  db: Db,
  id: number,
  s: { sizeAlertStep?: number; autosave?: AutosaveMode; autosaveIdleMinutes?: number; ignore?: string },
): void {
  if (s.sizeAlertStep) db.run('UPDATE repos SET size_alert_step = ? WHERE id = ?', s.sizeAlertStep, id);
  if (s.autosave) db.run('UPDATE repos SET autosave = ? WHERE id = ?', s.autosave, id);
  if (s.ignore !== undefined) db.run('UPDATE repos SET ignore = ? WHERE id = ?', s.ignore, id);
  if (s.autosaveIdleMinutes) {
    db.run('UPDATE repos SET autosave_idle_minutes = ? WHERE id = ?', s.autosaveIdleMinutes, id);
  }
}

/** The repo is not verified and has no host key, until it is verified at its new location. */
export const moveRepo = (
  db: Db,
  id: number,
  m: { url: string; branch: string; secret: Uint8Array | null; publicKey: string | null },
): void =>
  void db.run(
    "UPDATE repos SET url = ?, branch = ?, secret_enc = ?, public_key = ?, host_key = NULL, state = 'unverified' WHERE id = ?",
    m.url,
    m.branch,
    m.secret,
    m.publicKey,
    id,
  );

export const setRepoState = (db: Db, id: number, state: RepoState, detail: string | null): void =>
  void db.run('UPDATE repos SET state = ?, state_detail = ? WHERE id = ?', state, detail, id);

/** A note for the owners. The state does not change. */
export const setRepoDetail = (db: Db, id: number, detail: string): void =>
  void db.run('UPDATE repos SET state_detail = ? WHERE id = ?', detail, id);

/** Removes the note only if it starts with `start`. Other notes stay for the owners. */
export const clearRepoDetail = (db: Db, id: number, start: string): void =>
  void db.run(
    'UPDATE repos SET state_detail = NULL WHERE id = ? AND substr(state_detail, 1, length(?)) = ?',
    id,
    start,
    start,
  );

export const setHostKey = (db: Db, id: number, hostKey: string): void =>
  void db.run('UPDATE repos SET host_key = ? WHERE id = ?', hostKey, id);

export const setKnownHead = (db: Db, id: number, head: string | null, sizeBytes: number): void =>
  void db.run('UPDATE repos SET known_head = ?, size_bytes = ? WHERE id = ?', head, sizeBytes, id);

export const nightlyRepoIds = (db: Db): number[] =>
  db
    .all<{ id: number }>("SELECT id FROM repos WHERE autosave = 'night' AND state != 'unverified' ORDER BY id")
    .map((r) => r.id);

/** Only repos with unsaved changes. `last` is the time of the last change. */
export const idleRepos = (db: Db) =>
  db.all<{ id: number; minutes: number; last: string }>(
    `SELECT r.id, r.autosave_idle_minutes AS minutes, MAX(w.changed_at) AS last
     FROM repos r JOIN work_changes w ON w.repo_id = r.id
     WHERE r.autosave = 'idle' AND r.state != 'unverified' GROUP BY r.id ORDER BY r.id`,
  );
