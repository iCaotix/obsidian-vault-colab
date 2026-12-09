import { join, resolve } from 'node:path';
import { SERVER_NAME } from './federation/identity.ts';
import { allowedHosts } from './git/hosts.ts';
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
  /**
   * The name peers know this service by, in addresses such as `jenny@jennys-server`
   * (design doc: Federation). Not a domain. `publicHost` when left out.
   */
  serverName?: string;
  /**
   * Where peers and remote users' devices reach this service: scheme, host and
   * port (VAULT_COLAB_PUBLIC_URL). `https://<publicHost>` when left out, or
   * `http://localhost:<port>` for the public host `localhost`.
   */
  publicUrl?: string;
  /** Password for the first admin, created when the database has no users. */
  adminPassword: string | null;
  /** Accept local paths as repo URLs, with no credential. Tests only. */
  allowLocalRemotes: boolean;
  /**
   * Git hosts on private addresses that repos may use (VAULT_COLAB_PRIVATE_GIT_HOSTS):
   * host names, addresses or subnets. Any other private address is refused.
   */
  privateGitHosts?: string[];
  /** Minimum time between two fetches of one repo for reads; a save always fetches. */
  fetchIntervalMs: number;
  /** At most this long after the working copy changed, it is pushed to the host as its backup; 0 turns that off. */
  workBackupMs: number;
  /** The hour, service time, at which every repo's unsaved changes are saved; null turns it off. */
  autosaveHour: number | null;
  /** Where the database snapshot for backups goes. */
  backupDir: string;
  /** Time between two snapshots; 0 turns them off. */
  backupIntervalMs: number;
  /**
   * Take the client address from the last X-Forwarded-For entry, for the
   * per-address login limit. Only behind a proxy that sets that header, such as Caddy.
   */
  trustProxy?: boolean;
  /** Largest file the service accepts, in bytes (VAULT_COLAB_MAX_FILE_MB); larger ones are skipped by the plugin. */
  maxFileBytes: number;
  /** Write one line per request to stdout. On in the service, off in tests. */
  accessLog?: boolean;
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
    serverName: serverName(env.VAULT_COLAB_SERVER_NAME ?? env.VAULT_COLAB_PUBLIC_HOST ?? 'localhost'),
    publicUrl: env.VAULT_COLAB_PUBLIC_URL ? publicUrl(env.VAULT_COLAB_PUBLIC_URL) : undefined,
    adminPassword: env.VAULT_COLAB_ADMIN_PASSWORD ?? null,
    allowLocalRemotes: env.VAULT_COLAB_ALLOW_LOCAL_REMOTES === '1',
    privateGitHosts: privateGitHosts(env.VAULT_COLAB_PRIVATE_GIT_HOSTS),
    fetchIntervalMs: Number(env.VAULT_COLAB_FETCH_INTERVAL_MS ?? 60_000),
    workBackupMs: Number(env.VAULT_COLAB_WORK_BACKUP_MS ?? 300_000),
    autosaveHour: autosaveHour(env.VAULT_COLAB_AUTOSAVE_HOUR),
    backupDir: join(dataDir, 'backup'),
    backupIntervalMs: Number(env.VAULT_COLAB_BACKUP_INTERVAL_MS ?? 3_600_000),
    trustProxy: env.VAULT_COLAB_TRUST_PROXY === '1',
    maxFileBytes: maxFileMb(env.VAULT_COLAB_MAX_FILE_MB) * 1024 * 1024,
    accessLog: true,
  };
}

/** VAULT_COLAB_PRIVATE_GIT_HOSTS, checked at startup so a typo stops the service, not a verify. */
function privateGitHosts(raw: string | undefined): string[] {
  const entries = (raw ?? '').split(/[\s,]+/).filter(Boolean);
  allowedHosts(entries);
  return entries;
}

/** VAULT_COLAB_SERVER_NAME, or the public host: lower-case letters, digits, dots and dashes. */
function serverName(raw: string): string {
  const name = raw.toLowerCase();
  if (!SERVER_NAME.test(name)) {
    throw new Error(
      'VAULT_COLAB_SERVER_NAME must be lower-case letters, digits, dots and dashes, such as jennys-server',
    );
  }
  return name;
}

/** This service's URL for peers: VAULT_COLAB_PUBLIC_URL, or one made from the public host. */
export function ownUrl(config: Pick<Config, 'publicUrl' | 'publicHost' | 'port'>): string {
  if (config.publicUrl) return config.publicUrl;
  return config.publicHost === 'localhost' ? `http://localhost:${config.port}` : `https://${config.publicHost}`;
}

/** VAULT_COLAB_PUBLIC_URL: an http or https origin, with no path. */
function publicUrl(raw: string): string {
  const url = originOnly(raw);
  if (!url) throw new Error('VAULT_COLAB_PUBLIC_URL must be http:// or https:// with a host and no path');
  return url;
}

/** A URL's scheme, host and port when it is http or https with nothing else; undefined otherwise. */
export function originOnly(raw: string): string | undefined {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return undefined;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
  if (url.username || url.password || url.search || url.hash || (url.pathname !== '/' && url.pathname !== '')) {
    return undefined;
  }
  return url.origin;
}

/** VAULT_COLAB_AUTOSAVE_HOUR: 0 to 23, 3 by default, or `off`. */
function autosaveHour(raw: string | undefined): number | null {
  if (raw === undefined || raw === '') return 3;
  if (raw === 'off') return null;
  const hour = Number(raw);
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) {
    throw new Error('VAULT_COLAB_AUTOSAVE_HOUR must be an hour from 0 to 23, or off');
  }
  return hour;
}

/**
 * VAULT_COLAB_MAX_FILE_MB: a whole number of MiB, 25 by default. The service
 * holds a file in memory a few times over while it commits it (the JSON body,
 * its base64, the bytes), so the container's memory limit has to allow for it.
 */
function maxFileMb(raw: string | undefined): number {
  if (raw === undefined || raw === '') return 25;
  const mb = Number(raw);
  if (!Number.isInteger(mb) || mb < 1 || mb > 2048) {
    throw new Error('VAULT_COLAB_MAX_FILE_MB must be a whole number of MiB from 1 to 2048');
  }
  return mb;
}
