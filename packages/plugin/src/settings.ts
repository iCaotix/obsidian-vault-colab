import { t } from './i18n/index.ts';
import type { RemoteSession } from './services.ts';
import type { SyncedVault } from './synced-vault.ts';

// The settings of the plugin, in data.json, which never syncs (design doc:
// Plugin state). data.json does not contain the session tokens of the home
// service and of the peers. The keychain of Obsidian (secretStorage) contains
// them, for this vault on this device. They are encrypted if the system has
// that function.

export interface Settings {
  serviceUrl: string;
  username: string;
  /** The session token. It is in the keychain, and never in data.json. */
  token: string | null;
  deviceName: string;
  /** The vault on the service that this Obsidian vault syncs. */
  vaultId: number | null;
  /** The public key of the service of the current login. Null when it is not known. */
  service: string | null;
  /** The vault that this Obsidian vault synced. It must not sync a different one. Null before its first sync. */
  syncedVault: SyncedVault | null;
  /** Renames after the last sync, as vault paths. */
  pendingRenames: [string, string][];
  /** The highest size step that had a warning, for each repo id. */
  sizeWarned: Record<string, number>;
  /** The last shown note about a rewritten history, for each repo id. */
  historyWarned: Record<string, string>;
  /** Live co-editing of open Markdown notes (design doc: Live co-editing). */
  live: boolean;
  /** The device syncs automatically, and Save commits (design doc: Working copy and Save). */
  autoSync: boolean;
  /**
   * Automatic sync is paused on this device until this time (ms). With `until:
   * null`, the pause stays until the user resumes it. Sync now and Save still
   * sync.
   */
  autoSyncPause: { until: number | null } | null;
  /** Save asks for a commit message first. */
  askSaveMessage: boolean;
  /** Automatic sync sends local changes after this time without more changes. */
  sendDelaySeconds: number;
  /**
   * The largest file that this device syncs, in MiB, below the maximum of the
   * service. Null for the maximum of the service.
   */
  maxFileMib: number | null;
  /**
   * For each vault path: the blob sha of the last text that a note had in
   * common with its live document. The text is in the base store. It is the
   * base for edits after the end of the live state. Sync now clears this,
   * because its base is newer.
   */
  liveBases: Record<string, string>;
  /**
   * The ignore list, with one pattern on each line: vault paths that this
   * device does not sync. Null if it is not set. Then the default list applies.
   */
  ignore: string | null;
  /**
   * The sessions at peer services, by the name of the service (federation).
   * They are for folders that users of these services share. They come from the
   * home session, and never from a login.
   */
  remoteSessions: Record<string, RemoteSession>;
}

/** The settings of a device that has none. Each call makes a new object. Thus two callers do not share data. */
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

/** The functions of the keychain of Obsidian (`app.secretStorage`) that the plugin uses. */
export interface Secrets {
  getSecret(id: string): string | null;
  setSecret(id: string, secret: string): void;
}

/** The keychain entry with the session tokens of this vault, as JSON. Empty when there are none. */
export const TOKENS_SECRET = 'vault-colab-tokens';

interface Tokens {
  home: string | null;
  /** By the name of the peer service. */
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
 * The settings from data.json, together with the defaults and the session
 * tokens from the keychain. A key that is missing, for example after an update,
 * gets its default.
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

/** Writes the session tokens to the keychain if they changed. Returns the other settings, for data.json. */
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
