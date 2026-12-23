import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { snapshot } from '../src/backup.ts';
import { Db } from '../src/db.ts';

let root: string;
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'vault-collab-backup-'));
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('database snapshot', () => {
  it('copies the live WAL database into one complete file, and examines the file', async () => {
    const db = new Db(join(root, 'live.sqlite'));
    db.run(
      "INSERT INTO users (username, password_hash, author_name, author_email, created_at) VALUES ('a', 'h', 'A', 'a@x', 'now')",
    );
    const target = await snapshot(db.raw, join(root, 'backup'));
    // The test writes this after the snapshot. Thus it is not in the snapshot.
    db.run(
      "INSERT INTO users (username, password_hash, author_name, author_email, created_at) VALUES ('b', 'h', 'B', 'b@x', 'now')",
    );

    expect(existsSync(`${target}.partial`)).toBe(false);
    const copy = new DatabaseSync(target, { readOnly: true });
    try {
      expect(copy.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'delete' });
      expect(copy.prepare('SELECT username FROM users').all()).toEqual([{ username: 'a' }]);
      expect(copy.prepare('PRAGMA user_version').get()).toEqual(db.raw.prepare('PRAGMA user_version').get());
    } finally {
      copy.close();
    }

    // The next snapshot replaces it.
    await snapshot(db.raw, join(root, 'backup'));
    const again = new DatabaseSync(target, { readOnly: true });
    expect(again.prepare('SELECT COUNT(*) AS n FROM users').get()).toEqual({ n: 2 });
    again.close();
    db.close();
  });
});
