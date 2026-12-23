import { isInFolder, type MeResponse, type VaultInfo } from '@vault-collab/shared';
import { type App, Notice } from 'obsidian';
import type { ApiClient } from '../api.ts';
import { ApiError } from '../api-error.ts';
import { t } from '../i18n/index.ts';
import type { Services } from '../services.ts';
import type { Settings } from '../settings.ts';
import { mountContexts } from '../sync/contexts.ts';
import { defaultIgnore, type IgnoreMatcher, ignoreMatcher } from '../sync/ignore.ts';

// The data that all the parts of the plugin share. Each part in obsidian/ gets
// this object and only the other parts that it calls.

export function message(e: unknown): string {
  if (e instanceof ApiError && e.outdated) return t(e.outdated === 'client' ? 'version.client' : 'version.service');
  return e instanceof Error ? e.message : String(e);
}

export class Core {
  readonly app: App;
  settings: Settings;
  readonly api: ApiClient;
  /** Sends the requests of each mount to its service: the home service, or a peer service for a remote mount. */
  readonly services: Services;
  /** The plugin's own files never sync. */
  readonly pluginDir: string;
  /** The last /me answer, for use between syncs. */
  me: MeResponse | null = null;
  /** The versions of the plugin and the service cannot operate together. From the last /me request. */
  private versionError: ApiError | null = null;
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

  get ignoreText(): string {
    return this.settings.ignore ?? defaultIgnore(this.app.vault.configDir);
  }

  ignored(path: string): boolean {
    const text = this.ignoreText;
    if (this.ignoredCache?.text !== text) this.ignoredCache = { text, match: ignoreMatcher(text) };
    return this.ignoredCache.match(path);
  }

  /** The sync state, for example a large download before it goes to its path, and the old file that it replaces. */
  inState(path: string): boolean {
    return isInFolder(`${this.pluginDir}/state`, path);
  }

  currentVault(): VaultInfo | null {
    return this.me?.vaults.find((v) => v.id === this.settings.vaultId) ?? null;
  }

  /** After the first sync, this Obsidian vault syncs no other vault (synced-vault.ts). */
  async rememberSynced(vault: VaultInfo): Promise<void> {
    const { service, serviceUrl: url, username, syncedVault: before } = this.settings;
    const now = { service: service!, url, username, id: vault.id };
    if (JSON.stringify(now) === JSON.stringify(before)) return;
    this.settings.syncedVault = now;
    await this.saveSettings();
  }

  /**
   * Null when there is no connection to the service, or when the service ended the
   * session of this device. Then the device deletes the session.
   */
  async refreshMe(): Promise<MeResponse | null> {
    try {
      this.me = await this.api.me();
      this.versionError = null;
    } catch (e) {
      this.versionError = e instanceof ApiError && e.outdated ? e : null;
      if (e instanceof ApiError && e.status === 401) await this.forgetSession();
      return null;
    }
    this.services.setVault(this.currentVault());
    for (const listener of this.meListeners) listener();
    return this.me;
  }

  /**
   * The mount gets its new name here immediately. Thus all the paths in the folder
   * belong to the mount, until the next /me answer contains the new name.
   */
  setMountName(mountId: number, name: string): void {
    for (const vault of this.me?.vaults ?? []) {
      for (const mount of vault.mounts) if (mount.id === mountId) mount.name = name;
    }
  }

  /** The returned function removes the listener. */
  onMe(listener: () => void): () => void {
    this.meListeners.add(listener);
    return () => this.meListeners.delete(listener);
  }

  async forgetSession(): Promise<void> {
    this.services.forget();
    this.settings.token = null;
    this.api.token = null;
    this.me = null;
    for (const listener of this.forgetListeners) listener();
    await this.saveSettings();
  }

  onForget(listener: () => void): void {
    this.forgetListeners.add(listener);
  }

  /** After refreshMe returned null for a device that is logged in. */
  get unreachableText(): string {
    return this.versionError ? message(this.versionError) : t('sync.unreachable');
  }

  /** For commands: a new /me answer. If the result is null, a notice tells why. */
  async requireMe(): Promise<MeResponse | null> {
    const me = this.settings.token ? await this.refreshMe() : null;
    if (!me) new Notice(this.settings.token ? this.unreachableText : t('need.login'));
    return me;
  }

  /** For commands: if the result is false, a notice tells what is missing. */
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
