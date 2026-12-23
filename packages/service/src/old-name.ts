import { existsSync, renameSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { SNAPSHOT_NAME } from './backup.ts';
import type { Config } from './config.ts';

// A data folder can come from a service with the name "Vault Colab". The refs
// with that name are in git/repo.ts.

const OLD_FILE = 'vault-colab.sqlite';

/**
 * Use this before the service opens the database. Without it, the service starts
 * with an empty database. The WAL goes first: a stop between the renames then
 * never leaves the new database without its WAL.
 */
export function adoptOldDatabase(config: Pick<Config, 'dbFile' | 'backupDir'>): void {
  const old = join(dirname(config.dbFile), OLD_FILE);
  if (existsSync(old) && !existsSync(config.dbFile)) {
    for (const suffix of ['-wal', '-shm', '']) {
      if (existsSync(old + suffix)) renameSync(old + suffix, config.dbFile + suffix);
    }
    console.log(`${OLD_FILE} has the new name ${config.dbFile}`);
  }
  // Thus a backup tool does not continue to copy an old snapshot.
  const oldSnapshot = join(config.backupDir, OLD_FILE);
  const snapshot = join(config.backupDir, SNAPSHOT_NAME);
  if (existsSync(oldSnapshot) && !existsSync(snapshot)) renameSync(oldSnapshot, snapshot);
}
