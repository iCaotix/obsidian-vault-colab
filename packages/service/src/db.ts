import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

// Schema of the design doc's Data model. Repo credentials are encrypted
// (secret_enc); tokens are stored as SHA-256 hashes only.
const SCHEMA_V1 = `
CREATE TABLE users (
  id INTEGER PRIMARY KEY,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,
  author_name TEXT NOT NULL,
  author_email TEXT NOT NULL,
  is_admin INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'disabled')),
  invited_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL
);

CREATE TABLE invites (
  id INTEGER PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  created_by INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_by INTEGER REFERENCES users(id),
  used_at TEXT
);

CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device_name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_used_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE TABLE vaults (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  name TEXT NOT NULL,
  UNIQUE (user_id, name)
);

CREATE TABLE repos (
  id INTEGER PRIMARY KEY,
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
  created_at TEXT NOT NULL
);

CREATE TABLE repo_owners (
  repo_id INTEGER NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id),
  added_by INTEGER REFERENCES users(id),
  PRIMARY KEY (repo_id, user_id)
);

CREATE TABLE shares (
  id INTEGER PRIMARY KEY,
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
  id INTEGER PRIMARY KEY,
  vault_id INTEGER NOT NULL REFERENCES vaults(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('root', 'share')),
  repo_id INTEGER REFERENCES repos(id) ON DELETE CASCADE,
  share_id INTEGER REFERENCES shares(id) ON DELETE CASCADE,
  name TEXT,
  CHECK (
    (kind = 'root' AND repo_id IS NOT NULL AND share_id IS NULL AND name IS NULL) OR
    (kind = 'share' AND share_id IS NOT NULL AND repo_id IS NULL AND name IS NOT NULL)
  )
);
CREATE UNIQUE INDEX mounts_root ON mounts (vault_id) WHERE kind = 'root';
CREATE UNIQUE INDEX mounts_name ON mounts (vault_id, name COLLATE NOCASE) WHERE kind = 'share';
`;

// Sessions get an id of their own, so a session list can name one without
// handing out its token hash.
const SCHEMA_V2 = `
CREATE TABLE sessions_v2 (
  id INTEGER PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device_name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_used_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
INSERT INTO sessions_v2 (token_hash, user_id, device_name, created_at, last_used_at, expires_at)
  SELECT token_hash, user_id, device_name, created_at, last_used_at, expires_at FROM sessions ORDER BY created_at;
DROP TABLE sessions;
ALTER TABLE sessions_v2 RENAME TO sessions;
CREATE INDEX sessions_user ON sessions (user_id);
`;

// Live co-editing: one document per file in a repo, behind an opaque id, and
// the ids each user was issued, through which mount (design doc: Live co-editing).
const SCHEMA_V3 = `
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
`;

// Crash safety for live documents: a snapshot of each open document's Yjs
// state, taken when it is loaded or committed, and every update since.
const SCHEMA_V4 = `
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
`;

// Ids never come back: without AUTOINCREMENT, SQLite gives a new row the
// highest id plus one, so deleting the newest mount handed its id to the next
// one, and a plugin keeps its sync state, and Obsidian its HTTP cache, by
// mount id. SQLite cannot add AUTOINCREMENT to a table, so each table with an
// id the API hands out is rebuilt, with foreign keys off (see migrate()).
const rebuild = (table: string, columns: string, body: string, indexes = '') => `
CREATE TABLE ${table}_v5 (${body});
INSERT INTO ${table}_v5 (${columns}) SELECT ${columns} FROM ${table};
DROP TABLE ${table};
ALTER TABLE ${table}_v5 RENAME TO ${table};
${indexes}`;

const SCHEMA_V5 = [
  rebuild(
    'users',
    'id, username, password_hash, author_name, author_email, is_admin, state, invited_by, created_at',
    `id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,
  author_name TEXT NOT NULL,
  author_email TEXT NOT NULL,
  is_admin INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'disabled')),
  invited_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL`,
  ),
  rebuild(
    'invites',
    'id, token_hash, created_by, created_at, expires_at, used_by, used_at',
    `id INTEGER PRIMARY KEY AUTOINCREMENT,
  token_hash TEXT NOT NULL UNIQUE,
  created_by INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_by INTEGER REFERENCES users(id),
  used_at TEXT`,
  ),
  rebuild(
    'sessions',
    'id, token_hash, user_id, device_name, created_at, last_used_at, expires_at',
    `id INTEGER PRIMARY KEY AUTOINCREMENT,
  token_hash TEXT NOT NULL UNIQUE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device_name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_used_at TEXT NOT NULL,
  expires_at TEXT NOT NULL`,
    'CREATE INDEX sessions_user ON sessions (user_id);',
  ),
  rebuild(
    'vaults',
    'id, user_id, name',
    `id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  name TEXT NOT NULL,
  UNIQUE (user_id, name)`,
  ),
  rebuild(
    'repos',
    'id, url, branch, auth_kind, secret_enc, public_key, host_key, known_head, size_bytes, size_alert_step, state, state_detail, created_at',
    `id INTEGER PRIMARY KEY AUTOINCREMENT,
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
  created_at TEXT NOT NULL`,
  ),
  rebuild(
    'shares',
    'id, repo_id, path, created_by, recipient_id, mode, state, created_at, accepted_at, revoked_at',
    `id INTEGER PRIMARY KEY AUTOINCREMENT,
  repo_id INTEGER NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  created_by INTEGER NOT NULL REFERENCES users(id),
  recipient_id INTEGER NOT NULL REFERENCES users(id),
  mode TEXT NOT NULL CHECK (mode IN ('rw', 'ro')),
  state TEXT NOT NULL CHECK (state IN ('offered', 'active', 'broken', 'revoked')),
  created_at TEXT NOT NULL,
  accepted_at TEXT,
  revoked_at TEXT`,
    `CREATE UNIQUE INDEX shares_open ON shares (repo_id, path, recipient_id)
  WHERE state IN ('offered', 'active');`,
  ),
  rebuild(
    'mounts',
    'id, vault_id, kind, repo_id, share_id, name',
    `id INTEGER PRIMARY KEY AUTOINCREMENT,
  vault_id INTEGER NOT NULL REFERENCES vaults(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('root', 'share')),
  repo_id INTEGER REFERENCES repos(id) ON DELETE CASCADE,
  share_id INTEGER REFERENCES shares(id) ON DELETE CASCADE,
  name TEXT,
  CHECK (
    (kind = 'root' AND repo_id IS NOT NULL AND share_id IS NULL AND name IS NULL) OR
    (kind = 'share' AND share_id IS NOT NULL AND repo_id IS NULL AND name IS NOT NULL)
  )`,
    `CREATE UNIQUE INDEX mounts_root ON mounts (vault_id) WHERE kind = 'root';
CREATE UNIQUE INDEX mounts_name ON mounts (vault_id, name COLLATE NOCASE) WHERE kind = 'share';`,
  ),
  // Ids deleted before this version may still be in use on devices, in plugin
  // state or as a cached 410, and those above today's highest id are unknown.
  // Each table goes on 1000 ids past its highest, once.
  ...['users', 'invites', 'sessions', 'vaults', 'repos', 'shares', 'mounts'].map(
    // sqlite_sequence has no key on name: the row the rebuild wrote is replaced, not joined.
    (t) => `DELETE FROM sqlite_sequence WHERE name = '${t}';
INSERT INTO sqlite_sequence (name, seq) SELECT '${t}', COALESCE(MAX(id), 0) + 1000 FROM ${t};`,
  ),
].join('\n');

/**
 * Working copy and Save: who changed which path since it was last saved, in
 * bytes, for the author and co-authors of the save. The working copy itself
 * is a ref in each clone.
 */
const SCHEMA_V6 = `
CREATE TABLE work_changes (
  repo_id INTEGER NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  bytes INTEGER NOT NULL,
  changed_at TEXT NOT NULL,
  PRIMARY KEY (repo_id, path, user_id)
);`;

/**
 * Federation: this service's Ed25519 key pair, made on first start; the
 * private key encrypted under the master key (design doc: Federation).
 */
const SCHEMA_V7 = `
CREATE TABLE service_key (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  private_enc BLOB NOT NULL,
  public_key TEXT NOT NULL,
  created_at TEXT NOT NULL
);`;

/**
 * Federation (docs/federation-plan.md, step 2). Peers and their invites; a
 * remote user is a `users` row with its peer, on the owning service; offers
 * from peers and the mounts of kind `remote` they become, on the home
 * service; and the assertion ids already used, against replays. `mounts` is
 * rebuilt for the new kind, keeping its id counter, so ids never come back.
 */
const SCHEMA_V8 = `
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

ALTER TABLE users ADD COLUMN peer_id INTEGER REFERENCES peers(id);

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

CREATE TEMP TABLE mounts_seq AS SELECT seq FROM sqlite_sequence WHERE name = 'mounts';
CREATE TABLE mounts_v8 (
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
INSERT INTO mounts_v8 (id, vault_id, kind, repo_id, share_id, name)
  SELECT id, vault_id, kind, repo_id, share_id, name FROM mounts;
DROP TABLE mounts;
ALTER TABLE mounts_v8 RENAME TO mounts;
UPDATE sqlite_sequence SET seq = MAX(seq, COALESCE((SELECT seq FROM mounts_seq), 0)) WHERE name = 'mounts';
DROP TABLE mounts_seq;
CREATE UNIQUE INDEX mounts_root ON mounts (vault_id) WHERE kind = 'root';
CREATE UNIQUE INDEX mounts_name ON mounts (vault_id, name COLLATE NOCASE) WHERE kind IN ('share', 'remote');`;

/**
 * Federation, step 4: the name this service had when it last started, so a
 * change of VAULT_COLAB_SERVER_NAME is refused while peers know the old one.
 */
const SCHEMA_V9 = `ALTER TABLE service_key ADD COLUMN name TEXT;`;

/**
 * When a repo's unsaved changes are saved by themselves (TODO: Settings): at
 * night, as before, after a time without changes, or never.
 */
/** A repo's ignore list (TODO: Settings): repo paths the working copy never takes from anyone. */
const SCHEMA_V11 = `ALTER TABLE repos ADD COLUMN ignore TEXT NOT NULL DEFAULT '';`;

const SCHEMA_V10 = `
ALTER TABLE repos ADD COLUMN autosave TEXT NOT NULL DEFAULT 'night' CHECK (autosave IN ('night', 'idle', 'off'));
ALTER TABLE repos ADD COLUMN autosave_idle_minutes INTEGER NOT NULL DEFAULT 120;`;

/**
 * Setup links (design doc: Accounts): one-time codes, stored as hashes, that
 * log one device of an account in, made by the admin; the vault they name,
 * if any, is the one the device takes.
 */
const SCHEMA_V12 = `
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
CREATE INDEX setup_codes_user ON setup_codes (user_id);`;

/** Each session's plugin version, as its device last reported it, for the admin page's status. */
const SCHEMA_V13 = `ALTER TABLE sessions ADD COLUMN client_version TEXT;`;

/** The audit log (design doc: Accounts, admin page): who did what, kept for a year. */
const SCHEMA_V14 = `
CREATE TABLE audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  actor TEXT,
  action TEXT NOT NULL,
  target TEXT,
  detail TEXT
);
CREATE INDEX audit_log_at ON audit_log (at);`;

/** A label on an invite, such as "for Anna", so the admin page's list says whom it was for. */
const SCHEMA_V15 = `ALTER TABLE invites ADD COLUMN label TEXT;`;

interface Migration {
  sql: string;
  /** Rebuilds tables that others reference: run with foreign keys off, then check them. */
  rebuildsTables?: boolean;
}

/** In order; `PRAGMA user_version` counts the ones applied. Exported for the migration tests. */
export const MIGRATIONS: readonly Migration[] = [
  { sql: SCHEMA_V1 },
  { sql: SCHEMA_V2 },
  { sql: SCHEMA_V3 },
  { sql: SCHEMA_V4 },
  { sql: SCHEMA_V5, rebuildsTables: true },
  { sql: SCHEMA_V6 },
  { sql: SCHEMA_V7 },
  { sql: SCHEMA_V8, rebuildsTables: true },
  { sql: SCHEMA_V9 },
  { sql: SCHEMA_V10 },
  { sql: SCHEMA_V11 },
  { sql: SCHEMA_V12 },
  { sql: SCHEMA_V13 },
  { sql: SCHEMA_V14 },
  { sql: SCHEMA_V15 },
];

export type Row = Record<string, SQLInputValue>;

export class Db {
  readonly raw: DatabaseSync;

  /** `upTo`: stop after this many migrations; only tests build an older schema. */
  constructor(file: string, upTo = MIGRATIONS.length) {
    this.raw = new DatabaseSync(file);
    this.raw.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
    this.migrate(upTo);
  }

  /** The schema's version: how many migrations ran. */
  schemaVersion(): number {
    return Number((this.raw.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
  }

  private migrate(upTo: number): void {
    const current = this.schemaVersion();
    for (let v = current; v < upTo; v++) {
      const { sql, rebuildsTables } = MIGRATIONS[v]!;
      // Dropping a table with foreign keys on would cascade into the tables
      // that reference it. The pragma has no effect inside a transaction, so it
      // goes around it, and every reference is checked before the commit.
      if (rebuildsTables) this.raw.exec('PRAGMA foreign_keys = OFF');
      try {
        this.tx(() => {
          this.raw.exec(sql);
          if (rebuildsTables) {
            const broken = this.raw.prepare('PRAGMA foreign_key_check').all();
            if (broken.length > 0) throw new Error(`migration ${v + 1} broke foreign keys: ${JSON.stringify(broken)}`);
          }
          this.raw.exec(`PRAGMA user_version = ${v + 1}`);
        });
      } finally {
        if (rebuildsTables) this.raw.exec('PRAGMA foreign_keys = ON');
      }
    }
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
