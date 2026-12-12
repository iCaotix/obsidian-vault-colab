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
  /** How long a file's transfer may stand still (http/transfers.ts); tests use less. */
  stallMs?: number;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const dataDir = resolve(env.VAULT_COLAB_DATA_DIR ?? './data');
  const keyB64 = env.VAULT_COLAB_MASTER_KEY;
  if (!keyB64) throw new Error('VAULT_COLAB_MASTER_KEY is not set (base64 of 32 random bytes)');
  const masterKey = Buffer.from(keyB64, 'base64');
  if (masterKey.length !== 32) throw new Error('VAULT_COLAB_MASTER_KEY must decode to 32 bytes');
  return {
    port: whole(env, 'PORT', 8080, 0, 65_535, 'a port from 0 to 65535'),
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
    fetchIntervalMs: whole(env, 'VAULT_COLAB_FETCH_INTERVAL_MS', 60_000, 0, MAX_TIMER_MS, MILLISECONDS),
    workBackupMs: whole(env, 'VAULT_COLAB_WORK_BACKUP_MS', 300_000, 0, MAX_TIMER_MS, MILLISECONDS),
    autosaveHour:
      env.VAULT_COLAB_AUTOSAVE_HOUR === 'off'
        ? null
        : whole(env, 'VAULT_COLAB_AUTOSAVE_HOUR', 3, 0, 23, 'an hour from 0 to 23, or off'),
    backupDir: join(dataDir, 'backup'),
    backupIntervalMs: whole(env, 'VAULT_COLAB_BACKUP_INTERVAL_MS', 3_600_000, 0, MAX_TIMER_MS, MILLISECONDS),
    trustProxy: env.VAULT_COLAB_TRUST_PROXY === '1',
    // The service holds a file in memory a few times over while it commits it (the
    // JSON body, its base64, the bytes): the container's memory limit has to allow for it.
    maxFileBytes:
      whole(env, 'VAULT_COLAB_MAX_FILE_MB', 25, 1, 2048, 'a whole number of MiB from 1 to 2048') * 1024 * 1024,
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

/** The longest delay a Node timer takes. */
const MAX_TIMER_MS = 2 ** 31 - 1;
const MILLISECONDS = `milliseconds from 0 to ${MAX_TIMER_MS}`;

/**
 * A whole number from the environment, `fallback` when unset or empty.
 * Anything else outside min..max stops the service at startup, saying that
 * `name` must be `what`.
 */
function whole(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max: number, what: string): number {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${name} must be ${what}`);
  return n;
}
