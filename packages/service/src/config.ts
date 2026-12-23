import { join, resolve } from 'node:path';
import type { ProtocolRange } from '@vault-collab/shared';
import { SERVER_NAME } from './federation/identity.ts';
import { allowedHosts } from './git/hosts.ts';
import type { RateLimits } from './ratelimit.ts';

export interface Config {
  port: number;
  dataDir: string;
  dbFile: string;
  clonesDir: string;
  /** 32 bytes. It encrypts the stored repo credentials (docs/design/security.md, Credentials). */
  masterKey: Buffer;
  /** The host name in noreply addresses: `<user>@users.noreply.<host>`. */
  publicHost: string;
  /** The name of this service for its peers (docs/design/federation.md). The default is `publicHost`. */
  serverName?: string;
  /**
   * The address at which peers and the devices of remote users connect to this
   * service: scheme, host and port. For the default, see `ownUrl`.
   */
  publicUrl?: string;
  /** The service makes the first admin only when the database has no users. */
  adminPassword: string | null;
  /** Accept local paths as repo URLs, without a credential. This is only for tests. */
  allowLocalRemotes: boolean;
  /** Host names, addresses or subnets. The service rejects all other private addresses. */
  privateGitHosts?: string[];
  /** The minimum time between two fetches of one repo for reads. A save always fetches. */
  fetchIntervalMs: number;
  /** The maximum time after a change before the working copy goes to the host as its backup. 0 stops these backups. */
  workBackupMs: number;
  /** In the time zone of the service. Null stops the automatic save at night. */
  autosaveHour: number | null;
  /** The folder for the database snapshot. */
  backupDir: string;
  /** The time between two snapshots. 0 stops them. */
  backupIntervalMs: number;
  /**
   * Read the client address from the last X-Forwarded-For entry. Use this only
   * behind a proxy that sets this header, for example Caddy.
   */
  trustProxy?: boolean;
  /** The plugin skips larger files. */
  maxFileBytes: number;
  /** The largest web page (docs/design/web-pages.md). The default is 50 MiB. */
  maxSnapshotBytes?: number;
  /** All the web pages of one user together. The default is 500 MiB. */
  snapshotQuotaBytes?: number;
  /** This is on in the service and off in tests. */
  accessLog?: boolean;
  /** Values that replace the default limits. Tests use small values. */
  rateLimits?: Partial<RateLimits>;
  /** It replaces the version of the protocol. Only for tests. */
  protocol?: ProtocolRange;
  /** The maximum time without progress in the transfer of a file (http/transfers.ts). Tests use a shorter time. */
  stallMs?: number;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const dataDir = resolve(env.VAULT_COLLAB_DATA_DIR ?? './data');
  const keyB64 = env.VAULT_COLLAB_MASTER_KEY;
  if (!keyB64) throw new Error('VAULT_COLLAB_MASTER_KEY is not set (base64 of 32 random bytes)');
  const masterKey = Buffer.from(keyB64, 'base64');
  if (masterKey.length !== 32) throw new Error('VAULT_COLLAB_MASTER_KEY must decode to 32 bytes');
  return {
    port: whole(env, 'PORT', 8080, 0, 65_535, 'a port from 0 to 65535'),
    dataDir,
    dbFile: join(dataDir, 'vault-collab.sqlite'),
    clonesDir: join(dataDir, 'clones'),
    masterKey,
    publicHost: env.VAULT_COLLAB_PUBLIC_HOST ?? 'localhost',
    serverName: serverName(env.VAULT_COLLAB_SERVER_NAME ?? env.VAULT_COLLAB_PUBLIC_HOST ?? 'localhost'),
    publicUrl: env.VAULT_COLLAB_PUBLIC_URL ? publicUrl(env.VAULT_COLLAB_PUBLIC_URL) : undefined,
    adminPassword: env.VAULT_COLLAB_ADMIN_PASSWORD ?? null,
    allowLocalRemotes: env.VAULT_COLLAB_ALLOW_LOCAL_REMOTES === '1',
    privateGitHosts: privateGitHosts(env.VAULT_COLLAB_PRIVATE_GIT_HOSTS),
    fetchIntervalMs: whole(env, 'VAULT_COLLAB_FETCH_INTERVAL_MS', 60_000, 0, MAX_TIMER_MS, MILLISECONDS),
    workBackupMs: whole(env, 'VAULT_COLLAB_WORK_BACKUP_MS', 300_000, 0, MAX_TIMER_MS, MILLISECONDS),
    autosaveHour:
      env.VAULT_COLLAB_AUTOSAVE_HOUR === 'off'
        ? null
        : whole(env, 'VAULT_COLLAB_AUTOSAVE_HOUR', 3, 0, 23, 'an hour from 0 to 23, or off'),
    backupDir: join(dataDir, 'backup'),
    backupIntervalMs: whole(env, 'VAULT_COLLAB_BACKUP_INTERVAL_MS', 3_600_000, 0, MAX_TIMER_MS, MILLISECONDS),
    trustProxy: env.VAULT_COLLAB_TRUST_PROXY === '1',
    maxFileBytes:
      whole(env, 'VAULT_COLLAB_MAX_FILE_MB', 25, 1, 2048, 'an integer number of MiB from 1 to 2048') * 1024 * 1024,
    maxSnapshotBytes:
      whole(env, 'VAULT_COLLAB_MAX_PAGE_MB', 50, 1, 2048, 'an integer number of MiB from 1 to 2048') * 1024 * 1024,
    snapshotQuotaBytes:
      whole(env, 'VAULT_COLLAB_PAGE_QUOTA_MB', 500, 0, 1_048_576, 'an integer number of MiB from 0 to 1048576') *
      1024 *
      1024,
    accessLog: true,
  };
}

/** An incorrect value stops the service when it starts, and not a later verify. */
function privateGitHosts(raw: string | undefined): string[] {
  const entries = (raw ?? '').split(/[\s,]+/).filter(Boolean);
  allowedHosts(entries);
  return entries;
}

function serverName(raw: string): string {
  const name = raw.toLowerCase();
  if (!SERVER_NAME.test(name)) {
    throw new Error(
      'VAULT_COLLAB_SERVER_NAME must be lower-case letters, digits, dots and dashes, for example jennys-server',
    );
  }
  return name;
}

export const DEFAULT_MAX_SNAPSHOT_BYTES = 50 * 1024 * 1024;
export const DEFAULT_SNAPSHOT_QUOTA_BYTES = 500 * 1024 * 1024;

export function snapshotLimits(config: Pick<Config, 'maxSnapshotBytes' | 'snapshotQuotaBytes'>) {
  return {
    maxBytes: config.maxSnapshotBytes ?? DEFAULT_MAX_SNAPSHOT_BYTES,
    quotaBytes: config.snapshotQuotaBytes ?? DEFAULT_SNAPSHOT_QUOTA_BYTES,
  };
}

export function ownUrl(config: Pick<Config, 'publicUrl' | 'publicHost' | 'port'>): string {
  if (config.publicUrl) return config.publicUrl;
  return config.publicHost === 'localhost' ? `http://localhost:${config.port}` : `https://${config.publicHost}`;
}

function publicUrl(raw: string): string {
  const url = originOnly(raw);
  if (!url) throw new Error('VAULT_COLLAB_PUBLIC_URL must be http:// or https:// with a host and without a path');
  return url;
}

/** The scheme, host and port of a URL, if it is http or https and contains nothing else. */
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

/** `fallback` if the variable is not set or empty. A value outside min..max stops the service when it starts. */
function whole(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max: number, what: string): number {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${name} must be ${what}`);
  return n;
}
