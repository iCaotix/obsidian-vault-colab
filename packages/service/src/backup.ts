import { mkdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';

export const SNAPSHOT_NAME = 'vault-colab.sqlite';

/**
 * Write a consistent copy of the live database to `<dir>/vault-colab.sqlite`
 * (design doc: Deployment, backups). A plain file copy of a WAL database taken
 * while it writes can be unusable; SQLite's online backup is not. The copy is
 * checked, switched out of WAL mode so it is one self-contained file, and
 * renamed into place, so a backup tool reading the directory sees either the
 * previous copy or the new one, never half of one.
 */
export async function snapshot(source: DatabaseSync, dir: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  const target = join(dir, SNAPSHOT_NAME);
  const partial = `${target}.partial`;
  await rm(partial, { force: true });
  try {
    await backup(source, partial);
    const copy = new DatabaseSync(partial);
    try {
      const check = copy.prepare('PRAGMA quick_check').get() as { quick_check: string };
      if (check.quick_check !== 'ok') throw new Error(`the copy failed its check: ${check.quick_check}`);
      copy.exec('PRAGMA journal_mode = DELETE');
    } finally {
      copy.close();
    }
    await rename(partial, target);
    return target;
  } catch (e) {
    await rm(partial, { force: true });
    throw e;
  }
}

/** One snapshot now, from the command line: `node src/backup.ts`, e.g. through `docker exec`. */
if (import.meta.main) {
  const { loadConfig } = await import('./config.ts');
  const config = loadConfig();
  const db = new DatabaseSync(config.dbFile, { readOnly: true });
  try {
    console.log(`snapshot written to ${await snapshot(db, config.backupDir)}`);
  } finally {
    db.close();
  }
}
