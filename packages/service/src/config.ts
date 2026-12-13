import { join, resolve } from 'node:path';
import { SERVER_NAME } from './federation/identity.ts';
import { allowedHosts } from './git/hosts.ts';
import type { RateLimits } from './ratelimit.ts';

export interface Config {
  port: number;
  dataDir: string;
  dbFile: string;
  clonesDir: string;
  /** 32 bytes. This key encrypts the stored repo credentials (design doc: Credentials). */
  masterKey: Buffer;
  /** The host name in noreply addresses: `<user>@users.noreply.<host>`. */
  publicHost: string;
  /**
   * The name that peers use for this service in addresses, for example
   * `jenny@jennys-server` (design doc: Federation). It is not a domain. The
   * default is `publicHost`.
   */
  serverName?: string;
  /**
   * The address at which peers and the devices of remote users connect to this
   * service: scheme, host and port (VAULT_COLAB_PUBLIC_URL). The default is
   * `https://<publicHost>`. For the public host `localhost`, it is
   * `http://localhost:<port>`.
   */
  publicUrl?: string;
  /** The password of the first admin. The service makes this admin when the database has no users. */
  adminPassword: string | null;
  /** Accept local paths as repo URLs, without a credential. This is only for tests. */
  allowLocalRemotes: boolean;
  /**
   * Git hosts on private addresses that repos can use
   * (VAULT_COLAB_PRIVATE_GIT_HOSTS): host names, addresses or subnets. The
   * service rejects all other private addresses.
   */
  privateGitHosts?: string[];
  /** The minimum time between two fetches of one repo for reads. A save always fetches. */
  fetchIntervalMs: number;
  /**
   * The maximum time after a change of the working copy before the service
   * pushes it to the host as its backup. 0 stops these backups.
   */
  workBackupMs: number;
  /**
   * The hour, in the time zone of the service, at which the service saves the
   * unsaved changes of all the repos. Null stops this.
   */
  autosaveHour: number | null;
  /** The folder for the database snapshot for backups. */
  backupDir: string;
  /** The time between two snapshots. 0 stops them. */
  backupIntervalMs: number;
  /**
   * Read the client address from the last X-Forwarded-For entry, for the login
   * limit on each address. Use this only behind a proxy that sets this header,
   * for example Caddy.
   */
  trustProxy?: boolean;
  /** The largest file that the service accepts, in bytes (VAULT_COLAB_MAX_FILE_MB). The plugin skips larger files. */
  maxFileBytes: number;
  /** Write one line to stdout for each request. This is on in the service and off in tests. */
  accessLog?: boolean;
  /** Values that replace the limits in the design doc. Tests use small values. */
  rateLimits?: Partial<RateLimits>;
  /**
   * The maximum time that the transfer of a file can have no progress
   * (http/transfers.ts). Tests use a shorter time.
   */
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
    // While the service commits a file, the file is in memory more than one
    // time (the JSON body, its base64, the bytes). The memory limit of the
    // container must be sufficient for this.
    maxFileBytes:
      whole(env, 'VAULT_COLAB_MAX_FILE_MB', 25, 1, 2048, 'an integer number of MiB from 1 to 2048') * 1024 * 1024,
    accessLog: true,
  };
}

/**
 * VAULT_COLAB_PRIVATE_GIT_HOSTS. The service examines the value when it starts.
 * Thus an incorrect value stops the service, and not a later verify.
 */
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
      'VAULT_COLAB_SERVER_NAME must be lower-case letters, digits, dots and dashes, for example jennys-server',
    );
  }
  return name;
}

/** The URL of this service for peers: VAULT_COLAB_PUBLIC_URL, or a URL from the public host. */
export function ownUrl(config: Pick<Config, 'publicUrl' | 'publicHost' | 'port'>): string {
  if (config.publicUrl) return config.publicUrl;
  return config.publicHost === 'localhost' ? `http://localhost:${config.port}` : `https://${config.publicHost}`;
}

/** VAULT_COLAB_PUBLIC_URL: an http or https origin, without a path. */
function publicUrl(raw: string): string {
  const url = originOnly(raw);
  if (!url) throw new Error('VAULT_COLAB_PUBLIC_URL must be http:// or https:// with a host and without a path');
  return url;
}

/** The scheme, host and port of a URL, if it is http or https and contains nothing else. If not, undefined. */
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

/** The longest delay that a Node timer accepts. */
const MAX_TIMER_MS = 2 ** 31 - 1;
const MILLISECONDS = `milliseconds from 0 to ${MAX_TIMER_MS}`;

/**
 * An integer from the environment, or `fallback` if it is not set or empty. A
 * value outside min..max stops the service when it starts. The message tells
 * that `name` must be `what`.
 */
function whole(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max: number, what: string): number {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${name} must be ${what}`);
  return n;
}
