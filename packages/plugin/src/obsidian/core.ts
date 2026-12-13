import type { MeResponse, VaultInfo } from '@vault-colab/shared';
import { type App, Notice } from 'obsidian';
import { type ApiClient, ApiError } from '../api.ts';
import { t } from '../i18n/index.ts';
import type { Services } from '../services.ts';
import type { Settings } from '../settings.ts';
import { mountContexts } from '../sync/contexts.ts';
import { defaultIgnore, type IgnoreMatcher, ignoreMatcher } from '../sync/ignore.ts';

// The data that all the parts of the plugin share. This is the settings, the
// client of the home service, the services of the mounts and the session. It
// also includes the user and the vaults from the last /me answer. Each part in
// obsidian/ gets this object and only the other parts that it calls. main.ts
// connects them.

/** The message of an error, for a notice. */
export function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export class Core {
  readonly app: App;
  settings: Settings;
  readonly api: ApiClient;
  /** Sends the requests of each mount to its service: the home service, or a peer service for a remote mount. */
  readonly services: Services;
  /** The folder of the plugin's own files. They never sync. */
  readonly pluginDir: string;
  /** The last /me answer, for use between syncs. */
  me: MeResponse | null = null;
  private readonly store: (settings: Settings) => Promise<void>;
  private ignoredCache: { text: string; match: IgnoreMatcher } | null = null;
  private readonly meListeners = new Set<() => void>();
  private readonly forgetListeners = new Set<() => void>();

  constructor(o: {
    app: App;
    settings: Settings;
    store: (settings: Settings) => Promise<void>;
    api: ApiClient;
    services: Services;
    pluginDir: string;
  }) {
    this.app = o.app;
    this.settings = o.settings;
    this.store = o.store;
    this.api = o.api;
    this.services = o.services;
    this.pluginDir = o.pluginDir;
  }

  async saveSettings(): Promise<void> {
    await this.store(this.settings);
  }

  /** The ignore list in the settings, or the default list. */
  get ignoreText(): string {
    return this.settings.ignore ?? defaultIgnore(this.app.vault.configDir);
  }

  /** Vault paths on the ignore list. */
  ignored(path: string): boolean {
    const text = this.ignoreText;
    if (this.ignoredCache?.text !== text) this.ignoredCache = { text, match: ignoreMatcher(text) };
    return this.ignoredCache.match(path);
  }

  currentVault(): VaultInfo | null {
    return this.me?.vaults.find((v) => v.id === this.settings.vaultId) ?? null;
  }

  /**
   * This runs immediately before a sync of this vault. From now on, this
   * Obsidian vault syncs no other vault (synced-vault.ts).
   */
  async rememberSynced(vault: VaultInfo): Promise<void> {
    const { service, serviceUrl: url, username, syncedVault: before } = this.settings;
    const now = { service: service ?? before?.service ?? null, url, username, id: vault.id };
    if (JSON.stringify(now) === JSON.stringify(before)) return;
    this.settings.syncedVault = now;
    await this.saveSettings();
  }

  /**
   * Ask /me again. Null when there is no connection to the service, or when the
   * service ended the session of this device. Then the device deletes the
   * session.
   */
  async refreshMe(): Promise<MeResponse | null> {
    try {
      this.me = await this.api.me();
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) await this.forgetSession();
      return null;
    }
    this.services.setVault(this.currentVault());
    for (const listener of this.meListeners) listener();
    return this.me;
  }

  /**
   * The user renamed a shared folder in the vault. The mount gets the new name
   * here immediately. Thus all the paths in the folder belong to the mount,
   * until the next /me answer contains the name from the service.
   */
  setMountName(mountId: number, name: string): void {
    for (const vault of this.me?.vaults ?? []) {
      for (const mount of vault.mounts) if (mount.id === mountId) mount.name = name;
    }
  }

  /** Calls `listener` after each /me answer. The returned function stops this. */
  onMe(listener: () => void): () => void {
    this.meListeners.add(listener);
    return () => this.meListeners.delete(listener);
  }

  /** Delete the session of this device, after a logout or after the service ended it. */
  async forgetSession(): Promise<void> {
    this.services.forget();
    this.settings.token = null;
    this.api.token = null;
    this.me = null;
    for (const listener of this.forgetListeners) listener();
    await this.saveSettings();
  }

  /** Calls `listener` after the device deletes the session, to close the objects that used it. */
  onForget(listener: () => void): void {
    this.forgetListeners.add(listener);
  }

  /** For commands: true if the device is logged in and a vault is selected. If not, a notice tells what is missing. */
  requireVault(): boolean {
    if (!this.settings.token) {
      new Notice(t('need.login'));
      return false;
    }
    if (this.settings.vaultId === null) {
      new Notice(t('need.vault'));
      return false;
    }
    return true;
  }

  /** The mount that contains a vault path, with the path in the mount. */
  mountOf(path: string): { id: number; mountPath: string } | null {
    const vault = this.currentVault();
    if (!vault) return null;
    const contexts = mountContexts(vault, {
      configDir: this.app.vault.configDir,
      pluginDir: this.pluginDir,
      username: this.settings.username,
      renames: [],
      ignored: (p) => this.ignored(p),
    });
    const mount = contexts.find((m) => path.startsWith(m.folder) && !m.exclude(path));
    return mount ? { id: mount.id, mountPath: path.slice(mount.folder.length) } : null;
  }
}
