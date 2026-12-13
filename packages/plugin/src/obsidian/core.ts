import type { MeResponse, VaultInfo } from '@vault-colab/shared';
import { type App, Notice } from 'obsidian';
import { type ApiClient, ApiError } from '../api.ts';
import { t } from '../i18n/index.ts';
import type { Services } from '../services.ts';
import type { Settings } from '../settings.ts';
import { mountContexts } from '../sync/contexts.ts';
import { defaultIgnore, type IgnoreMatcher, ignoreMatcher } from '../sync/ignore.ts';

// What every part of the plugin shares: its settings, the client of the
// home service and the services of the vault's mounts, the user and their
// vaults as /me last answered, and the session. The parts in obsidian/ each
// take this, and only the other parts they call; main.ts wires them.

/** An error's message, for a notice. */
export function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export class Core {
  readonly app: App;
  settings: Settings;
  readonly api: ApiClient;
  /** Routes each mount's requests to its service: home, or a peer's for a remote mount. */
  readonly services: Services;
  /** Where the plugin's own files are; they never sync. */
  readonly pluginDir: string;
  /** The last /me answer, for what happens between syncs. */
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

  /** The ignore list as it is in the settings, or the default list. */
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

  /** About to sync this vault: from now on, this Obsidian vault syncs no other (synced-vault.ts). */
  async rememberSynced(vault: VaultInfo): Promise<void> {
    const { service, serviceUrl: url, username, syncedVault: before } = this.settings;
    const now = { service: service ?? before?.service ?? null, url, username, id: vault.id };
    if (JSON.stringify(now) === JSON.stringify(before)) return;
    this.settings.syncedVault = now;
    await this.saveSettings();
  }

  /** Ask /me again; null when the service can't be reached, or ended this device's session, which is then forgotten. */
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
   * A shared folder was renamed in the vault: its mount takes the new name
   * here at once, so every path in it maps to the mount, until the next /me
   * answer has the name from the service.
   */
  setMountName(mountId: number, name: string): void {
    for (const vault of this.me?.vaults ?? []) {
      for (const mount of vault.mounts) if (mount.id === mountId) mount.name = name;
    }
  }

  /** Called after each /me answer, until the function it answers is called. */
  onMe(listener: () => void): () => void {
    this.meListeners.add(listener);
    return () => this.meListeners.delete(listener);
  }

  /** Forget this device's session: logged out, or ended at the service. */
  async forgetSession(): Promise<void> {
    this.services.forget();
    this.settings.token = null;
    this.api.token = null;
    this.me = null;
    for (const listener of this.forgetListeners) listener();
    await this.saveSettings();
  }

  /** Called once the session is forgotten, to close what used it. */
  onForget(listener: () => void): void {
    this.forgetListeners.add(listener);
  }

  /** For commands: logged in, with a vault chosen; otherwise a notice says what is missing. */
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

  /** The mount a vault path belongs to, with its path inside the mount. */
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
