import { t } from './i18n/index.ts';
import type { RemoteSession } from './services.ts';

// The plugin's settings, kept in data.json, which never syncs (design doc:
// Plugin state).

export interface Settings {
  serviceUrl: string;
  username: string;
  /** Session token. */
  token: string | null;
  deviceName: string;
  /** The service vault this Obsidian vault is. */
  vaultId: number | null;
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

/** Settings as data.json has them, over the defaults: a key it lacks, as after an update, gets its default. */
export function loadSettings(stored: Partial<Settings> | null, isMobile: boolean): Settings {
  return { ...defaultSettings(isMobile), ...stored };
}
