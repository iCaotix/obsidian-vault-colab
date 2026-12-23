import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Db, SCHEMA_VERSION } from '../src/db.ts';

let root: string;
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'vault-collab-db-'));
});
afterAll(() => rm(root, { recursive: true, force: true }));

/** Two users with a vault each, a repo in the first vault, and a share of it in the second. */
function filled(file: string): Db {
  const db = new Db(file);
  db.raw.exec(`
    INSERT INTO users (id, username, password_hash, author_name, author_email, created_at)
      VALUES (1, 'marcel', 'h', 'M', 'm@x', 't'), (2, 'anna', 'h', 'A', 'a@x', 't');
    INSERT INTO repos (id, url, branch, auth_kind, created_at) VALUES (1, '/r', 'main', 'none', 't');
    INSERT INTO vaults (id, user_id, name) VALUES (1, 1, 'Personal'), (2, 2, 'Travel');
    INSERT INTO shares (id, repo_id, path, created_by, recipient_id, mode, state, created_at)
      VALUES (1, 1, 'Trip/', 1, 2, 'rw', 'active', 't');
    INSERT INTO mounts (id, vault_id, kind, repo_id) VALUES (1, 1, 'root', 1);
    INSERT INTO mounts (id, vault_id, kind, share_id, name) VALUES (2, 2, 'share', 1, 'Trip');
    INSERT INTO live_documents (id, repo_id, path) VALUES ('d', 1, 'Trip/Packing.md');
    INSERT INTO live_grants (user_id, document_id, mount_id, issued_at) VALUES (2, 'd', 2, 't');
  `);
  return db;
}

describe('the database', () => {
  it('keeps its rows when the service starts again', () => {
    const file = join(root, 'again.sqlite');
    filled(file).close();
    const db = new Db(file);
    expect(db.schemaVersion()).toBe(SCHEMA_VERSION);
    expect(db.all('SELECT username FROM users ORDER BY id')).toEqual([{ username: 'marcel' }, { username: 'anna' }]);
    expect(db.get('PRAGMA foreign_keys')).toEqual({ foreign_keys: 1 });
    db.close();
  });

  /** Without the comments and the spaces, and with the columns in one sequence. */
  const tables = (db: Db) =>
    db
      .all<{ name: string }>("SELECT name FROM sqlite_master WHERE type IN ('table', 'index') ORDER BY name")
      .map(({ name }) => ({
        name,
        columns: db.all('SELECT name, type, "notnull", dflt_value, pk FROM pragma_table_info(?) ORDER BY name', name),
        references: db.all('SELECT "table", "from", "to", on_delete FROM pragma_foreign_key_list(?) ORDER BY 2', name),
        indexes: db.all('SELECT name, "unique", partial FROM pragma_index_list(?) ORDER BY name', name),
      }));

  it('gets the current schema from version 18, and keeps its rows', () => {
    const file = join(root, 'version-18.sqlite');
    const old = filled(file);
    old.raw.exec(`
      DROP TABLE session_ends;
      DROP TABLE snapshots;
      CREATE TABLE snapshots (
        id TEXT PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        size_bytes INTEGER NOT NULL,
        received_bytes INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        expires_at TEXT
      );
      CREATE INDEX snapshots_user ON snapshots (user_id);
      INSERT INTO snapshots VALUES ('page', 1, 10, 10, 't', NULL);
      PRAGMA user_version = 18;
    `);
    old.close();
    const db = new Db(file);
    expect(db.schemaVersion()).toBe(SCHEMA_VERSION);
    const fresh = new Db(':memory:');
    expect(tables(db)).toEqual(tables(fresh));
    expect(db.get('SELECT * FROM snapshots')).toMatchObject({ id: 'page', received_bytes: 10, updated_at: null });
    expect(db.get('SELECT COUNT(*) AS n FROM mounts')).toEqual({ n: 2 });
    fresh.close();
    db.close();
  });

  it('is rejected if there is no migration from its schema version, and does not change', () => {
    for (const version of [17, SCHEMA_VERSION + 1]) {
      const file = join(root, `version-${version}.sqlite`);
      const db = filled(file);
      db.raw.exec(`PRAGMA user_version = ${version}`);
      expect(() => new Db(file), String(version)).toThrow(`has schema version ${version}`);
      expect(db.schemaVersion()).toBe(version);
      expect(db.get('SELECT COUNT(*) AS n FROM users')).toEqual({ n: 2 });
      db.close();
    }
  });

  it('never uses the id of a deleted mount again, and deletes the grants of that mount', () => {
    const db = filled(':memory:');
    const mount = "INSERT INTO mounts (vault_id, kind, share_id, name) VALUES (2, 'share', 1, 'Trip')";
    db.run('DELETE FROM mounts WHERE id = 2');
    expect(db.get('SELECT COUNT(*) AS n FROM live_grants')).toEqual({ n: 0 });
    expect(db.run(mount).id).toBe(3);
    db.run('DELETE FROM mounts WHERE id = 3');
    expect(db.run(mount).id).toBe(4);
    db.close();
  });

  it('accepts one root for each vault, and one name for each user, share folder and active peer', () => {
    const db = filled(':memory:');
    const user = 'INSERT INTO users (username, password_hash, author_name, author_email, created_at)';
    expect(() => db.run(`${user} VALUES ('ANNA', 'h', 'x', 'x', 't')`)).toThrow(/UNIQUE/);
    expect(() => db.run("INSERT INTO mounts (vault_id, kind, repo_id) VALUES (1, 'root', 1)")).toThrow(/UNIQUE/);

    const peer = 'INSERT INTO peers (id, name, url, public_key, created_at)';
    db.run(`${peer} VALUES (1, 'jennys-server', 'http://j', 'k', 't')`);
    expect(() => db.run(`${peer} VALUES (2, 'Jennys-Server', 'http://k', 'k', 't')`)).toThrow(/UNIQUE/);
    db.run(`INSERT INTO remote_offers (id, peer_id, remote_share_id, recipient_id, shared_by, folder_name, mode, state, created_at)
      VALUES (1, 1, 3, 1, 'jenny@jennys-server', 'Trip', 'rw', 'active', 't')`);
    // A remote mount must have its offer, and the mount id at the service that owns the share.
    expect(() =>
      db.run("INSERT INTO mounts (vault_id, kind, name, remote_mount_id) VALUES (1, 'remote', 'Trip', 7)"),
    ).toThrow(/CHECK/);
    const remote = 'INSERT INTO mounts (vault_id, kind, offer_id, remote_mount_id, name)';
    db.run(`${remote} VALUES (1, 'remote', 1, 7, 'Trip')`);
    expect(() => db.run(`${remote} VALUES (1, 'remote', 1, 8, 'trip')`)).toThrow(/UNIQUE/);
    db.close();
  });
});
