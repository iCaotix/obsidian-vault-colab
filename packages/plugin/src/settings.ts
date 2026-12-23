import { t } from './i18n/index.ts';
import type { RemoteSession } from './services.ts';
import type { SyncedVault } from './synced-vault.ts';
import type { WebPageEntry } from './web-page.ts';

// The settings of the plugin, in data.json, which never syncs. data.json does
// not contain the session tokens. They are in the keychain of Obsidian
// (secretStorage), for this vault on this device.

export interface Settings {
  serviceUrl: string;
  username: string;
  /** It is in the keychain, and never in data.json. */
  token: string | null;
  deviceName: string;
  /** The vault on the service that this Obsidian vault syncs. */
  vaultId: number | null;
  /** The public key of the service of the current login. Null before the first login. */
  service: string | null;
  /** The vault that this Obsidian vault synced. It must not sync a different one. Null before its first sync. */
  syncedVault: SyncedVault | null;
  /** Renames after the last sync, as vault paths. */
  pendingRenames: [string, string][];
  /** The highest size step that had a warning, for each repo id. */
  sizeWarned: Record<string, number>;
  /** The last shown note about a rewritten history, for each repo id. */
  historyWarned: Record<string, string>;
  live: boolean;
  autoSync: boolean;
  /** The time is in ms. With `until: null`, the pause stays until the user resumes it. */
  autoSyncPause: { until: number | null } | null;
  askSaveMessage: boolean;
  /** Automatic sync sends local changes after this time without more changes. */
  sendDelaySeconds: number;
  /** The largest file that this device syncs. Null for the maximum of the service. */
  maxFileMib: number | null;
  /** Above this number of deletions in one sync of a folder, the device asks before it sends them. */
  maxDeletions: number;
  /** The deletions that wait for the answer of the user. While they wait, automatic sync stops. */
  heldDeletions: HeldDeletions | null;
  /**
   * For each vault path: the blob sha of the last text that a note had in common
   * with its live document. It is the base for edits after the end of the live
   * state, and its text is in the base store. Sync now clears this, because its
   * base is newer.
   */
  liveBases: Record<string, string>;
  /** One pattern on each line, for vault paths. Null for the default list. */
  ignore: string | null;
  /** By the name of the peer service (federation). They come from the home session, and never from a login. */
  remoteSessions: Record<string, RemoteSession>;
  /** The web pages whose key is not on the service yet, by their id (docs/design/web-pages.md). */
  webPages: Record<string, WebPageEntry>;
  /** Renames of notes and folders with a web page, as vault paths, until the service has them. */
  webPageRenames: [string, string][];
}

/** Vault paths and folders, as the sync found them (MountResult). */
export interface HeldDeletions {
  paths: string[];
  emptiedShares: { folder: string; paths: string[] }[];
}

/** Each call makes a new object. Thus two callers do not share data. */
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
    maxDeletions: 20,
    heldDeletions: null,
    liveBases: {},
    ignore: null,
    remoteSessions: {},
    webPages: {},
    webPageRenames: [],
  };
}

/** `app.secretStorage` of Obsidian. */
export interface Secrets {
  getSecret(id: string): string | null;
  setSecret(id: string, secret: string): void;
}

/** The keychain entry with the session tokens of this vault, as JSON. */
export const TOKENS_SECRET = 'vault-collab-tokens';

interface Tokens {
  home: string | null;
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

/** A key that is missing in data.json gets its default. */
export function loadSettings(stored: Partial<Settings> | null, isMobile: boolean, secrets: Secrets): Settings {
  const settings = { ...defaultSettings(isMobile), ...stored };
  const tokens = readTokens(secrets.getSecret(TOKENS_SECRET));
  settings.token = tokens.home;
  settings.remoteSessions = Object.fromEntries(
    Object.entries(settings.remoteSessions).map(([name, s]) => [name, { ...s, token: tokens.remote[name] ?? null }]),
  );
  return settings;
}

/** Returns the settings for data.json, without the tokens. */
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
