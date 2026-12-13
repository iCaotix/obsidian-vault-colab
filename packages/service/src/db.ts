import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

// The schema from the Data model of the design doc. Repo credentials are
// encrypted (secret_enc). The database contains only the SHA-256 hashes of
// tokens.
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

// Sessions get their own id. Thus a list of sessions can identify a session
// without its token hash.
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

// Live co-editing. There is one document for each file in a repo, with an
// opaque id. The table also records the ids that each user received, and the
// mount for each id (design doc: Live co-editing).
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

// Protection of live documents against a crash: a snapshot of the Yjs state of
// each open document, from its load or its last commit, and all the updates
// after that.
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

// The database never uses an id again. Without AUTOINCREMENT, SQLite gives a
// new row the highest id plus one. If the newest mount was deleted, the next
// mount got its id. But the plugin keeps its sync state by mount id, and
// Obsidian keeps its HTTP cache by mount id.
//
// SQLite cannot add AUTOINCREMENT to a table. Thus the migration makes a new
// table for each table with an id that the API gives out. During this, foreign
// keys are off (see migrate()).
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
  // Devices can still have ids that were deleted before this version, in the
  // state of the plugin or in a cached 410. If such an id is above the current
  // highest id, it is not known. Thus each table skips 1000 ids after its
  // highest id, one time.
  ...['users', 'invites', 'sessions', 'vaults', 'repos', 'shares', 'mounts'].map(
    // sqlite_sequence has no key on name. Thus the migration replaces the row
    // from the new table, and does not add a second one.
    (t) => `DELETE FROM sqlite_sequence WHERE name = '${t}';
INSERT INTO sqlite_sequence (name, seq) SELECT '${t}', COALESCE(MAX(id), 0) + 1000 FROM ${t};`,
  ),
].join('\n');

/**
 * Working copy and Save. The table records who changed each path after its last
 * save, in bytes, for the author and the co-authors of the save. The working
 * copy is a ref in each clone.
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
 * Federation: the Ed25519 key pair of this service. The service makes it at the
 * first start. The master key encrypts the private key (design doc:
 * Federation).
 */
const SCHEMA_V7 = `
CREATE TABLE service_key (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  private_enc BLOB NOT NULL,
  public_key TEXT NOT NULL,
  created_at TEXT NOT NULL
);`;

/**
 * Federation (docs/federation-plan.md, step 2). This migration adds these
 * items:
 *
 * - peers and their invites
 * - remote users: rows in `users` with their peer, on the service that owns the
 *   share
 * - offers from peers, and the mounts of the type `remote` that they become, on
 *   the home service
 * - the assertion ids that were used, to prevent replays
 *
 * It makes a new `mounts` table for the new type and keeps the id counter. Thus
 * the database never uses an id again.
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
 * Federation, step 4: the name of this service at its last start. Thus the
 * service can reject a change of VAULT_COLAB_SERVER_NAME while peers know the
 * old name.
 */
const SCHEMA_V9 = `ALTER TABLE service_key ADD COLUMN name TEXT;`;

/**
 * When the service saves the unsaved changes of a repo (TODO: Settings): at
 * night, as before, after a time without changes, or never.
 */
/** The ignore list of a repo (TODO: Settings): repo paths that the working copy does not accept from any user. */
const SCHEMA_V11 = `ALTER TABLE repos ADD COLUMN ignore TEXT NOT NULL DEFAULT '';`;

const SCHEMA_V10 = `
ALTER TABLE repos ADD COLUMN autosave TEXT NOT NULL DEFAULT 'night' CHECK (autosave IN ('night', 'idle', 'off'));
ALTER TABLE repos ADD COLUMN autosave_idle_minutes INTEGER NOT NULL DEFAULT 120;`;

/**
 * Setup links (design doc: Accounts): one-time codes that the admin makes,
 * stored as hashes. Each code logs one device of an account in. If the link
 * contains a vault, the device uses that vault.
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

/** The plugin version of each session, from the last message of its device, for the status on the admin page. */
const SCHEMA_V13 = `ALTER TABLE sessions ADD COLUMN client_version TEXT;`;

/**
 * The audit log (design doc: Accounts, admin page): who did an action and which
 * action. The service keeps it for one year.
 */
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

/**
 * A label on an invite, for example "for Anna". Thus the list on the admin page
 * shows the person for whom the invite is.
 */
const SCHEMA_V15 = `ALTER TABLE invites ADD COLUMN label TEXT;`;

interface Migration {
  sql: string;
  /** Makes new tables for tables that other tables reference. Run it with foreign keys off, and then examine them. */
  rebuildsTables?: boolean;
}

/**
 * In sequence. `PRAGMA user_version` counts the migrations that were applied.
 * The export is for the migration tests.
 */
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

  /** `upTo`: stop after this number of migrations. Only tests make an older schema. */
  constructor(file: string, upTo = MIGRATIONS.length) {
    this.raw = new DatabaseSync(file);
    this.raw.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
    this.migrate(upTo);
  }

  /** The version of the schema: the number of migrations that ran. */
  schemaVersion(): number {
    return Number((this.raw.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
  }

  private migrate(upTo: number): void {
    const current = this.schemaVersion();
    for (let v = current; v < upTo; v++) {
      const { sql, rebuildsTables } = MIGRATIONS[v]!;
      // If foreign keys are on and a table is deleted, the deletion also
      // applies to the tables that reference it. The pragma has no effect
      // inside a transaction. Thus it is before and after the transaction. The
      // code examines all the references before the commit.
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
