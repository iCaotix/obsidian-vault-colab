import { join, resolve } from 'node:path';
import type { RateLimits } from './ratelimit.ts';

export interface Config {
  port: number;
  dataDir: string;
  dbFile: string;
  clonesDir: string;
  /** 32 bytes; encrypts repo credentials at rest (design doc: Credentials). */
  masterKey: Buffer;
  /** Host name used in noreply addresses: `<user>@users.noreply.<host>`. */
  publicHost: string;
  /** Password for the first admin, created when the database has no users. */
  adminPassword: string | null;
  /** Accept local paths as repo URLs, with no credential. Tests only. */
  allowLocalRemotes: boolean;
  /** Minimum time between two fetches of one repo for reads. */
  fetchIntervalMs: number;
  /** Where the database snapshot for backups goes. */
  backupDir: string;
  /** Time between two snapshots; 0 turns them off. */
  backupIntervalMs: number;
  /**
   * Take the client address from the last X-Forwarded-For entry, for the
   * per-address login limit. Only behind a proxy that sets that header, such as Caddy.
   */
  trustProxy?: boolean;
  /** Overrides of the design doc's limits; tests use small ones. */
  rateLimits?: Partial<RateLimits>;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const dataDir = resolve(env.VAULT_COLAB_DATA_DIR ?? './data');
  const keyB64 = env.VAULT_COLAB_MASTER_KEY;
  if (!keyB64) throw new Error('VAULT_COLAB_MASTER_KEY is not set (base64 of 32 random bytes)');
  const masterKey = Buffer.from(keyB64, 'base64');
  if (masterKey.length !== 32) throw new Error('VAULT_COLAB_MASTER_KEY must decode to 32 bytes');
  return {
    port: Number(env.PORT ?? 8080),
    dataDir,
    dbFile: join(dataDir, 'vault-colab.sqlite'),
    clonesDir: join(dataDir, 'clones'),
    masterKey,
    publicHost: env.VAULT_COLAB_PUBLIC_HOST ?? 'localhost',
    adminPassword: env.VAULT_COLAB_ADMIN_PASSWORD ?? null,
    allowLocalRemotes: env.VAULT_COLAB_ALLOW_LOCAL_REMOTES === '1',
    fetchIntervalMs: Number(env.VAULT_COLAB_FETCH_INTERVAL_MS ?? 5000),
    backupDir: join(dataDir, 'backup'),
    backupIntervalMs: Number(env.VAULT_COLAB_BACKUP_INTERVAL_MS ?? 3_600_000),
    trustProxy: env.VAULT_COLAB_TRUST_PROXY === '1',
  };
}
