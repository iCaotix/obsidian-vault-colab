import { t } from './i18n/index.ts';
import type { RemoteSession } from './services.ts';
import type { SyncedVault } from './synced-vault.ts';

// The plugin's settings, kept in data.json, which never syncs (design doc:
// Plugin state). The session tokens, the home one and those at peers, are
// left out of data.json: Obsidian's keychain (secretStorage) holds them, for
// this vault on this device and encrypted where the system can.

export interface Settings {
  serviceUrl: string;
  username: string;
  /** Session token; in the keychain, never in data.json. */
  token: string | null;
  deviceName: string;
  /** The service vault this Obsidian vault is. */
  vaultId: number | null;
  /** The public key of the service logged in to; null when it is not known yet. */
  service: string | null;
  /** The vault this Obsidian vault has synced, the only one it may; null before its first sync. */
  syncedVault: SyncedVault | null;
  /** Renames seen since the last sync, as vault paths. */
  pendingRenames: [string, string][];
  /** Highest size step already warned about, per repo id. */
  sizeWarned: Record<string, number>;
  /** The note of a rewritten history already shown, per repo id. */
  historyWarned: Record<string, string>;
  /** Live co-editing of open Markdown notes (design doc: Live co-editing). */
  live: boolean;
  /** Sync by itself; Save commits (design doc: Working copy and Save). */
  autoSync: boolean;
  /**
   * Automatic sync paused on this device: until this time (ms), or with
   * `until: null` until turned on again. Sync now and Save still sync.
   */
  autoSyncPause: { until: number | null } | null;
  /** Save asks for a commit message first. */
  askSaveMessage: boolean;
  /** Automatic sync sends local changes once they paused this long. */
  sendDelaySeconds: number;
  /** Largest file this device syncs, in MiB, below the service's maximum; null for the service's. */
  maxFileMib: number | null;
  /**
   * Per vault path, the blob sha of the text a note last had in common with
   * its live document, kept in the base store: the base for edits made after
   * it left live. Cleared by Sync now, whose base is newer.
   */
  liveBases: Record<string, string>;
  /**
   * The ignore list, one pattern per line: vault paths this device leaves out
   * of sync. Null until set, which means the default list.
   */
  ignore: string | null;
  /**
   * Sessions at peer services, by service name (federation): for folders
   * shared by their users. Made from the home session, never by logging in.
   */
  remoteSessions: Record<string, RemoteSession>;
}

/** The settings of a device that has none yet; each call makes new ones, so nothing is shared. */
export function defaultSettings(isMobile: boolean): Settings {
  return {
    serviceUrl: '',
    username: '',
    token: null,
    deviceName: t('device.default', { kind: t(isMobile ? 'device.mobile' : 'device.desktop') }),
    vaultId: null,
    service: null,
    syncedVault: null,
    pendingRenames: [],
    sizeWarned: {},
    historyWarned: {},
    live: true,
    autoSync: true,
    autoSyncPause: null,
    askSaveMessage: false,
    sendDelaySeconds: 2,
    maxFileMib: null,
    liveBases: {},
    ignore: null,
    remoteSessions: {},
  };
}

/** What the plugin needs of Obsidian's keychain (`app.secretStorage`). */
export interface Secrets {
  getSecret(id: string): string | null;
  setSecret(id: string, secret: string): void;
}

/** The keychain entry with this vault's session tokens, as JSON; empty when there are none. */
export const TOKENS_SECRET = 'vault-colab-tokens';

interface Tokens {
  home: string | null;
  /** By peer service name. */
  remote: Record<string, string>;
}

function readTokens(secret: string | null): Tokens {
  try {
    const tokens = JSON.parse(secret || 'null') as Partial<Tokens> | null;
    return { home: tokens?.home ?? null, remote: tokens?.remote ?? {} };
  } catch {
    return { home: null, remote: {} };
  }
}

/**
 * Settings as data.json has them, over the defaults (a key it lacks, as after
 * an update, gets its default), with the session tokens from the keychain.
 */
export function loadSettings(stored: Partial<Settings> | null, isMobile: boolean, secrets: Secrets): Settings {
  const settings = { ...defaultSettings(isMobile), ...stored };
  const tokens = readTokens(secrets.getSecret(TOKENS_SECRET));
  settings.token = tokens.home;
  settings.remoteSessions = Object.fromEntries(
    Object.entries(settings.remoteSessions).map(([name, s]) => [name, { ...s, token: tokens.remote[name] ?? null }]),
  );
  return settings;
}

/** Puts the session tokens in the keychain, when they changed, and answers the rest, for data.json. */
export function storeSettings(settings: Settings, secrets: Secrets): object {
  const remote: Record<string, string> = {};
  for (const [name, s] of Object.entries(settings.remoteSessions)) if (s.token) remote[name] = s.token;
  const secret =
    settings.token || Object.keys(remote).length > 0 ? JSON.stringify({ home: settings.token, remote }) : '';
  if (secret !== (secrets.getSecret(TOKENS_SECRET) ?? '')) secrets.setSecret(TOKENS_SECRET, secret);
  const { token: _, ...rest } = settings;
  return {
    ...rest,
    remoteSessions: Object.fromEntries(
      Object.entries(settings.remoteSessions).map(([name, { token: _, ...s }]) => [name, s]),
    ),
  };
}
