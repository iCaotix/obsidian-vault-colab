import { mkdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';

export const SNAPSHOT_NAME = 'vault-colab.sqlite';

/**
 * Writes a consistent copy of the live database to `<dir>/vault-colab.sqlite`
 * (design doc: Deployment, backups). A usual file copy of a WAL database can be
 * damaged if the database writes at the same time. The online backup of SQLite
 * does not have this problem.
 *
 * The code examines the copy and sets it to a mode without WAL. Thus the copy
 * is one complete file. Then the code renames it to its path. Thus a backup
 * tool that reads the folder sees the previous copy or the new copy, and never
 * an incomplete one.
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
      if (check.quick_check !== 'ok') throw new Error(`the copy is damaged: ${check.quick_check}`);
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

/** Makes one snapshot now, from the command line: `node src/backup.ts`, for example through `docker exec`. */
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
