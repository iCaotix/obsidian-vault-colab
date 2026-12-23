import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

/**
 * `PRAGMA user_version` of the database. Increase it with each change of the
 * schema (docs/design/development.md, Upgrades).
 */
export const SCHEMA_VERSION = 22;

/**
 * The schema (docs/design/data-model.md). The database never uses an id again
 * (AUTOINCREMENT), because the plugin keeps its sync state by mount id, and
 * Obsidian keeps its HTTP cache by mount id.
 */
const SCHEMA = `
CREATE TABLE users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,
  author_name TEXT NOT NULL,
  author_email TEXT NOT NULL,
  is_admin INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'disabled')),
  invited_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL,
  -- Federation: a user of a peer.
  peer_id INTEGER REFERENCES peers(id)
);

CREATE TABLE invites (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  token_hash TEXT NOT NULL UNIQUE,
  created_by INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_by INTEGER REFERENCES users(id),
  used_at TEXT,
  label TEXT
);

CREATE TABLE sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  token_hash TEXT NOT NULL UNIQUE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device_name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_used_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  client_version TEXT
);
CREATE INDEX sessions_user ON sessions (user_id);

-- Setup links (docs/design/accounts.md): one-time codes, stored as hashes.
CREATE TABLE setup_codes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code_hash TEXT NOT NULL UNIQUE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  vault_id INTEGER REFERENCES vaults(id) ON DELETE SET NULL,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  used_device TEXT
);
CREATE INDEX setup_codes_user ON setup_codes (user_id);

CREATE TABLE vaults (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  name TEXT NOT NULL,
  UNIQUE (user_id, name)
);

CREATE TABLE repos (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  url TEXT NOT NULL,
  branch TEXT NOT NULL,
  auth_kind TEXT NOT NULL CHECK (auth_kind IN ('ssh', 'https', 'none')),
  secret_enc BLOB,
  public_key TEXT,
  host_key TEXT,
  known_head TEXT,
  size_bytes INTEGER,
  size_alert_step INTEGER NOT NULL DEFAULT 1073741824,
  state TEXT NOT NULL DEFAULT 'unverified'
    CHECK (state IN ('unverified', 'ok', 'no_push', 'unreachable')),
  state_detail TEXT,
  created_at TEXT NOT NULL,
  autosave TEXT NOT NULL DEFAULT 'night' CHECK (autosave IN ('night', 'idle', 'off')),
  autosave_idle_minutes INTEGER NOT NULL DEFAULT 120,
  -- Repo paths that the working copy does not accept from any user.
  ignore TEXT NOT NULL DEFAULT ''
);

CREATE TABLE repo_owners (
  repo_id INTEGER NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id),
  added_by INTEGER REFERENCES users(id),
  PRIMARY KEY (repo_id, user_id)
);

CREATE TABLE shares (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  repo_id INTEGER NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  created_by INTEGER NOT NULL REFERENCES users(id),
  recipient_id INTEGER NOT NULL REFERENCES users(id),
  mode TEXT NOT NULL CHECK (mode IN ('rw', 'ro')),
  state TEXT NOT NULL CHECK (state IN ('offered', 'active', 'broken', 'revoked')),
  created_at TEXT NOT NULL,
  accepted_at TEXT,
  revoked_at TEXT
);
CREATE UNIQUE INDEX shares_open ON shares (repo_id, path, recipient_id)
  WHERE state IN ('offered', 'active');

CREATE TABLE mounts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  vault_id INTEGER NOT NULL REFERENCES vaults(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('root', 'share', 'remote')),
  repo_id INTEGER REFERENCES repos(id) ON DELETE CASCADE,
  share_id INTEGER REFERENCES shares(id) ON DELETE CASCADE,
  offer_id INTEGER REFERENCES remote_offers(id) ON DELETE CASCADE,
  remote_mount_id INTEGER,
  name TEXT,
  CHECK (
    (kind = 'root' AND repo_id IS NOT NULL AND share_id IS NULL AND offer_id IS NULL AND name IS NULL) OR
    (kind = 'share' AND share_id IS NOT NULL AND repo_id IS NULL AND offer_id IS NULL AND name IS NOT NULL) OR
    (kind = 'remote' AND offer_id IS NOT NULL AND remote_mount_id IS NOT NULL AND repo_id IS NULL
      AND share_id IS NULL AND name IS NOT NULL)
  )
);
CREATE UNIQUE INDEX mounts_root ON mounts (vault_id) WHERE kind = 'root';
CREATE UNIQUE INDEX mounts_name ON mounts (vault_id, name COLLATE NOCASE) WHERE kind IN ('share', 'remote');

-- Live co-editing (docs/design/data-model.md, live_documents and live_grants).
CREATE TABLE live_documents (
  id TEXT PRIMARY KEY,
  repo_id INTEGER NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  UNIQUE (repo_id, path)
);
CREATE TABLE live_grants (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  document_id TEXT NOT NULL REFERENCES live_documents(id) ON DELETE CASCADE,
  mount_id INTEGER NOT NULL REFERENCES mounts(id) ON DELETE CASCADE,
  issued_at TEXT NOT NULL,
  PRIMARY KEY (user_id, document_id, mount_id)
);

-- Protection of live documents against a crash (docs/design/data-model.md,
-- live_state and live_updates).
CREATE TABLE live_state (
  document_id TEXT PRIMARY KEY REFERENCES live_documents(id) ON DELETE CASCADE,
  base_sha TEXT,
  base_text TEXT NOT NULL,
  snapshot BLOB NOT NULL,
  typed TEXT NOT NULL
);
CREATE TABLE live_updates (
  id INTEGER PRIMARY KEY,
  document_id TEXT NOT NULL REFERENCES live_documents(id) ON DELETE CASCADE,
  user_id INTEGER,
  data BLOB NOT NULL
);
CREATE INDEX live_updates_document ON live_updates (document_id, id);

-- Who changed each path after its last save, for the author and the co-authors of the save.
CREATE TABLE work_changes (
  repo_id INTEGER NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  bytes INTEGER NOT NULL,
  changed_at TEXT NOT NULL,
  PRIMARY KEY (repo_id, path, user_id)
);

-- The time of the last change of each file, in milliseconds (docs/design/working-copy.md, Dates of the files).
CREATE TABLE file_dates (
  repo_id INTEGER NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  sha TEXT NOT NULL,
  mtime INTEGER NOT NULL,
  PRIMARY KEY (repo_id, path)
);

-- Git LFS (docs/design/git-lfs.md). A pointer blob in a tree, and the content of
-- its object: the sha of that content as a usual blob, which the devices see.
-- uploaded is 1 when the LFS server of the repo has the object.
CREATE TABLE lfs_blobs (
  repo_id INTEGER NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  pointer_sha TEXT NOT NULL,
  content_sha TEXT NOT NULL,
  oid TEXT NOT NULL,
  size INTEGER NOT NULL,
  uploaded INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (repo_id, pointer_sha)
);
CREATE UNIQUE INDEX lfs_blobs_content ON lfs_blobs (repo_id, content_sha);

-- Web pages (docs/design/web-pages.md). The encrypted file is in the data folder, with the id as its name.
CREATE TABLE snapshots (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  size_bytes INTEGER NOT NULL,
  received_bytes INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  expires_at TEXT,
  updated_at TEXT,
  -- An update in progress: the page that gets the file of this row after its last piece.
  replaces TEXT REFERENCES snapshots(id) ON DELETE CASCADE,
  -- The end of the last piece that came.
  received_at TEXT,
  -- The key, the title and the path as JSON, encrypted with the master key.
  share_enc BLOB,
  vault_id INTEGER REFERENCES vaults(id) ON DELETE SET NULL
);
CREATE INDEX snapshots_user ON snapshots (user_id);

-- Federation: the Ed25519 key pair of this service. The master key encrypts the
-- private key. The name is that of the last start. Thus the service can reject a
-- change of VAULT_COLLAB_SERVER_NAME while peers know the stored name.
CREATE TABLE service_key (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  private_enc BLOB NOT NULL,
  public_key TEXT NOT NULL,
  created_at TEXT NOT NULL,
  name TEXT
);

CREATE TABLE peers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  url TEXT NOT NULL,
  public_key TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'ended')),
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL,
  ended_at TEXT
);
CREATE UNIQUE INDEX peers_name ON peers (name COLLATE NOCASE) WHERE state = 'active';

CREATE TABLE peer_invites (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code_hash TEXT NOT NULL UNIQUE,
  created_by INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  peer_id INTEGER REFERENCES peers(id)
);

-- Peers that must still end the sessions of a user of this service. A name and
-- not an id, because the account can be deleted before the peer answers.
CREATE TABLE session_ends (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  peer_id INTEGER NOT NULL REFERENCES peers(id) ON DELETE CASCADE,
  username TEXT NOT NULL COLLATE NOCASE,
  created_at TEXT NOT NULL,
  UNIQUE (peer_id, username)
);

CREATE TABLE remote_offers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  peer_id INTEGER NOT NULL REFERENCES peers(id) ON DELETE CASCADE,
  remote_share_id INTEGER NOT NULL,
  recipient_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  shared_by TEXT NOT NULL,
  folder_name TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('rw', 'ro')),
  state TEXT NOT NULL CHECK (state IN ('offered', 'active', 'revoked')),
  created_at TEXT NOT NULL,
  UNIQUE (peer_id, remote_share_id)
);

CREATE TABLE assertion_uses (
  jti TEXT PRIMARY KEY,
  expires_at TEXT NOT NULL
);

-- The audit log (docs/design/accounts.md, Admin page).
CREATE TABLE audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  actor TEXT,
  action TEXT NOT NULL,
  target TEXT,
  detail TEXT
);
CREATE INDEX audit_log_at ON audit_log (at);
`;

/** By the version before it. The result has the same tables as SCHEMA. */
const MIGRATIONS: Record<number, string> = {
  18: `
ALTER TABLE snapshots ADD COLUMN updated_at TEXT;
ALTER TABLE snapshots ADD COLUMN replaces TEXT REFERENCES snapshots(id) ON DELETE CASCADE;
`,
  19: 'ALTER TABLE snapshots ADD COLUMN received_at TEXT;',
  20: `
CREATE TABLE session_ends (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  peer_id INTEGER NOT NULL REFERENCES peers(id) ON DELETE CASCADE,
  username TEXT NOT NULL COLLATE NOCASE,
  created_at TEXT NOT NULL,
  UNIQUE (peer_id, username)
);
`,
  21: `
ALTER TABLE snapshots ADD COLUMN share_enc BLOB;
ALTER TABLE snapshots ADD COLUMN vault_id INTEGER REFERENCES vaults(id) ON DELETE SET NULL;
`,
};

export type Row = Record<string, SQLInputValue>;

export class Db {
  readonly raw: DatabaseSync;

  constructor(file: string) {
    this.raw = new DatabaseSync(file);
    this.raw.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
    if (this.schemaVersion() === 0) {
      this.tx(() => this.raw.exec(`${SCHEMA} PRAGMA user_version = ${SCHEMA_VERSION};`));
    }
    this.migrate();
    const version = this.schemaVersion();
    if (version !== SCHEMA_VERSION) {
      this.raw.close();
      throw new Error(`${file} has schema version ${version}, and this service uses version ${SCHEMA_VERSION}`);
    }
  }

  /** All the migrations or none. Without a migration for its version, the database does not change. */
  private migrate(): void {
    const from = this.schemaVersion();
    if (from >= SCHEMA_VERSION || MIGRATIONS[from] === undefined) return;
    this.tx(() => {
      for (let version = from; version < SCHEMA_VERSION; version++) this.raw.exec(MIGRATIONS[version]!);
      this.raw.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    });
  }

  schemaVersion(): number {
    return Number((this.raw.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
  }

  get<T>(sql: string, ...params: SQLInputValue[]): T | undefined {
    return this.raw.prepare(sql).get(...params) as T | undefined;
  }

  all<T>(sql: string, ...params: SQLInputValue[]): T[] {
    return this.raw.prepare(sql).all(...params) as T[];
  }

  run(sql: string, ...params: SQLInputValue[]): { changes: number; id: number } {
    const r = this.raw.prepare(sql).run(...params);
    return { changes: Number(r.changes), id: Number(r.lastInsertRowid) };
  }

  tx<T>(fn: () => T): T {
    this.raw.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.raw.exec('COMMIT');
      return result;
    } catch (e) {
      this.raw.exec('ROLLBACK');
      throw e;
    }
  }

  close(): void {
    this.raw.close();
  }
}

export function now(): string {
  return new Date().toISOString();
}

export function inDays(days: number): string {
  return new Date(Date.now() + days * 86_400_000).toISOString();
}

export function inMinutes(minutes: number): string {
  return new Date(Date.now() + minutes * 60_000).toISOString();
}
