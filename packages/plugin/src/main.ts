import type { EditorState } from '@codemirror/state';
import { gitBlobSha, type MeResponse, type RepoInfo, syncLimits, type VaultInfo } from '@vault-colab/shared';
import {
  type App,
  editorInfoField,
  type MarkdownFileInfo,
  MarkdownView,
  Menu,
  Notice,
  Platform,
  Plugin,
  PluginSettingTab,
  parseYaml,
  Setting,
  type TAbstractFile,
  TFile,
  TFolder,
} from 'obsidian';
import { ApiClient, ApiError } from './api.ts';
import { liveEditor } from './live/editor.ts';
import { type EndReason, LiveManager, type LiveNote } from './live/manager.ts';
import { LiveManagers } from './live/managers.ts';
import { AdapterFiles, AdapterState, obsidianTransport } from './obsidian/adapters.ts';
import {
  AcceptSharesModal,
  ConfirmModal,
  ConnectRepoModal,
  DeployKeyModal,
  InviteModal,
  LoginModal,
  ManageRepoModal,
  ManageSharesModal,
  SaveMessageModal,
  SessionsModal,
  ShareModal,
  type UnsavedAction,
  type UnsavedGroup,
  UnsavedModal,
  VaultPickerModal,
} from './obsidian/modals.ts';
import { preview } from './review.ts';
import { type RemoteSession, Services } from './services.ts';
import { AutoSync } from './sync/auto.ts';
import { mountContexts, recordRename, renamesToKeep } from './sync/contexts.ts';
import { SyncEngine } from './sync/engine.ts';
import { EventsClient } from './sync/events.ts';
import { defaultIgnore, type IgnoreMatcher, ignoreMatcher, ignoreProblems } from './sync/ignore.ts';
import type { MountResult, PauseReason } from './sync/types.ts';

interface Settings {
  serviceUrl: string;
  username: string;
  /** Session token. data.json never syncs (design doc: Plugin state). */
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

const DEFAULTS: Settings = {
  serviceUrl: '',
  username: '',
  token: null,
  deviceName: `Obsidian ${Platform.isMobile ? 'mobile' : 'desktop'}`,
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

const CONFLICT = / \(conflict \d{4}-\d{2}-\d{2} [^)]+\)/;

export default class VaultColabPlugin extends Plugin {
  override settings: Settings = { ...DEFAULTS };
  api!: ApiClient;
  private engine!: SyncEngine;
  private files!: AdapterFiles;
  private state!: AdapterState;
  private statusEl!: HTMLElement;
  private liveEl!: HTMLElement;
  private live!: LiveManagers;
  /** Routes each mount's requests to its service: home, or a peer's for a remote mount. */
  services!: Services;
  /** Events from peer services, for remote mounts, by service name. */
  private readonly remoteEvents = new Map<string, EventsClient>();
  /** Which events sockets are up, '' for home: automatic sync relies on events only when all are. */
  private readonly eventsUp = new Map<string, boolean>();
  private lastSync: Date | null = null;
  /** Files synced but not saved, in every mount of the vault, as of the last check. */
  private unsaved = 0;
  private auto!: AutoSync;
  /** Live editor bindings, told of renames: a note renamed while live follows to its new name at once. */
  private readonly renameListeners = new Set<(from: string) => void>();
  private events!: EventsClient;
  /** The last /me answer, for rename handling between syncs. */
  me: MeResponse | null = null;
  private ignoredCache: { text: string; match: IgnoreMatcher } | null = null;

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

  get pluginDir(): string {
    return this.manifest.dir ?? `${this.app.vault.configDir}/plugins/${this.manifest.id}`;
  }

  override async onload(): Promise<void> {
    this.settings = { ...DEFAULTS, ...((await this.loadData()) as Partial<Settings> | null) };
    const adapter = this.app.vault.adapter;
    this.files = new AdapterFiles(adapter);
    this.state = new AdapterState(adapter, this.pluginDir);
    this.api = new ApiClient(this.settings.serviceUrl, this.settings.token, obsidianTransport);
    this.services = new Services({
      home: this.api,
      transport: obsidianTransport,
      deviceName: () => this.settings.deviceName,
      sessions: () => this.settings.remoteSessions,
      save: () => this.saveSettings(),
      renewed: (service) => this.remoteRenewed(service),
    });
    this.engine = new SyncEngine(this.files, this.services, this.state, parseYaml);

    this.statusEl = this.addStatusBarItem();
    // A click shows what the next Save commits.
    this.statusEl.addClass('mod-clickable');
    this.statusEl.setAttr('aria-label', 'Vault Colab');
    this.registerDomEvent(this.statusEl, 'click', (e) => this.statusMenu(e));
    this.renderStatus();

    // One live manager per service: home under '', a peer's under its name.
    this.live = new LiveManagers(
      (service) =>
        new LiveManager({
          serviceUrl: () => (service ? (this.settings.remoteSessions[service]?.url ?? '') : this.api.baseUrl),
          token: () => (service ? (this.settings.remoteSessions[service]?.token ?? null) : this.settings.token),
          // At a peer, others see jenny@jennys-server, in the colour she has at home.
          user: () =>
            liveUser(
              (service && this.settings.remoteSessions[service]?.username) || this.settings.username,
              this.settings.username,
            ),
          live: (mountId, path) => this.services.live(mountId, path),
          ended: (note, reason) => this.liveEnded(note, reason),
          changed: () => this.renderLive(),
        }),
    );
    this.liveEl = this.addStatusBarItem();
    this.registerEditorExtension(
      liveEditor({
        // obsidian.d.ts and this file see @codemirror/state's typings twice, as CJS and ESM.
        fileOf: (state: EditorState) =>
          (state.field(editorInfoField as never, false) as MarkdownFileInfo | undefined)?.file?.path ?? null,
        acquire: (path) => this.acquireLive(path),
        release: (note) => {
          this.live.release(note);
          this.renderLive();
        },
        baseText: (path) => this.baseText(path),
        rememberBase: (path, text) => this.rememberBase(path, text),
        onWake: (listener) => this.live.onWake(listener),
        onRename: (listener) => {
          this.renameListeners.add(listener);
          return () => this.renameListeners.delete(listener);
        },
      }),
    );
    this.registerEvent(this.app.workspace.on('active-leaf-change', () => this.renderLive()));
    // A phone suspends the app in the background, and its WebSocket with it.
    let hiddenAt = 0;
    this.registerDomEvent(document, 'visibilitychange', () => {
      if (document.visibilityState === 'hidden') hiddenAt = Date.now();
      else {
        const long = hiddenAt > 0 && Date.now() - hiddenAt > WAKE_RECONNECT_MS;
        this.live.wake(long);
        this.wakeEvents(long);
        this.auto.now();
      }
    });
    this.registerDomEvent(window, 'online', () => {
      this.live.wake(true);
      this.wakeEvents(true);
      this.auto.now();
    });

    // Design doc: Working copy and Save. The device syncs by itself; Save commits.
    this.auto = new AutoSync({
      enabled: () =>
        this.settings.autoSync &&
        !this.syncPaused() &&
        this.settings.token !== null &&
        this.settings.vaultId !== null &&
        // A desktop window behind another app reads as hidden, and keeps syncing; a phone's app in the background does not.
        (!Platform.isMobile || document.visibilityState === 'visible'),
      sync: () => this.sync(true),
      moved: () => this.moved(),
    });
    this.auto.setChangeDelay(this.settings.sendDelaySeconds * 1000);
    this.resumeLater();
    this.register(() => {
      if (this.resumeTimer !== null) window.clearTimeout(this.resumeTimer);
    });
    const changed = (path: string) => {
      // A live note reaches the others through the service; the plugin's own files never sync.
      if (this.live.find(path) || !this.mountOf(path)) return;
      this.auto.changed(path);
    };
    this.registerEvent(this.app.vault.on('create', (f) => changed(f.path)));
    this.registerEvent(this.app.vault.on('modify', (f) => changed(f.path)));
    this.registerEvent(this.app.vault.on('delete', (f) => changed(f.path)));
    this.registerEvent(
      this.app.vault.on('rename', (f, oldPath) => {
        changed(oldPath);
        changed(f.path);
      }),
    );
    // Design doc: Events. The service says when to sync; the timers stand in while it can't.
    this.events = new EventsClient({
      serviceUrl: () => this.api.baseUrl,
      token: () => this.settings.token,
      changed: (mounts) => void this.remoteChanged(mounts),
      connected: (up) => this.eventsConnected('', up),
    });
    this.app.workspace.onLayoutReady(() => {
      this.auto.start();
      this.auto.now();
      if (this.settings.token) this.events.start();
    });

    this.addRibbonIcon('save', 'Vault Colab: Save', () => void this.saveNow());
    this.addCommand({ id: 'save', name: 'Save', callback: () => void this.saveNow() });
    this.addCommand({ id: 'sync-now', name: 'Sync now', callback: () => void this.syncNow() });
    this.addCommand({ id: 'show-unsaved', name: 'Show unsaved changes', callback: () => void this.showUnsaved() });
    this.addCommand({
      id: 'pause-auto-sync-hour',
      name: 'Pause automatic sync for an hour',
      callback: () => void this.pauseSync(60 * 60_000),
    });
    this.addCommand({
      id: 'pause-auto-sync',
      name: 'Pause automatic sync until turned on again',
      callback: () => void this.pauseSync(null),
    });
    this.addCommand({ id: 'resume-auto-sync', name: 'Resume automatic sync', callback: () => void this.resumeSync() });
    this.addCommand({ id: 'log-in', name: 'Log in', callback: () => void this.logIn() });
    this.addCommand({ id: 'log-out', name: 'Log out', callback: () => void this.logOut() });
    this.addCommand({
      id: 'accept-shares',
      name: 'Add a folder shared with you',
      callback: () => void this.acceptShares(),
    });
    this.addCommand({ id: 'show-conflicts', name: 'Show conflicts', callback: () => this.showConflicts() });
    this.addCommand({ id: 'connect-repo', name: "Connect this vault's repo", callback: () => void this.connectRepo() });
    this.addCommand({
      id: 'create-invite',
      name: 'Create an invite (admin)',
      callback: () => void this.createInvite(),
    });
    this.addCommand({ id: 'manage-shares', name: 'Manage shares', callback: () => void this.manageShares() });
    this.addCommand({ id: 'devices', name: 'Logged-in devices', callback: () => void this.manageSessions() });
    this.addCommand({ id: 'manage-repo', name: "Manage this vault's repo", callback: () => void this.manageRepo() });

    this.registerEvent(
      this.app.workspace.on('file-menu', (menu, file) => {
        if (file instanceof TFolder && !file.isRoot()) {
          menu.addItem((item) =>
            item
              .setTitle('Share folder…')
              .setIcon('share-2')
              .onClick(() => void this.shareFolder(file.path)),
          );
        }
      }),
    );
    this.registerEvent(
      this.app.vault.on('rename', (file, oldPath) => {
        for (const listener of [...this.renameListeners]) listener(oldPath);
        void this.onRename(file, oldPath);
      }),
    );
    this.addSettingTab(new VaultColabSettingTab(this.app, this));

    if (this.settings.token) this.app.workspace.onLayoutReady(() => void this.refreshMe());
  }

  override onunload(): void {
    this.auto.stop();
    this.events.stop();
    this.stopRemoteEvents();
    this.live.closeAll();
    this.liveAction?.el.remove();
  }

  // --- live co-editing -------------------------------------------------------

  /**
   * The live note for a vault path, when it is a Markdown note in one of this
   * vault's mounts and the service lets it be live; rejects when the service
   * can't be reached, so the editor tries again.
   */
  private async acquireLive(path: string): Promise<LiveNote | null> {
    if (!this.settings.live || !this.settings.token || !path.toLowerCase().endsWith('.md')) return null;
    if (!this.currentVault()) await this.refreshMe();
    const mount = this.mountOf(path);
    if (!mount) return null;
    const remote = this.services.remoteOf(mount.id)?.service;
    try {
      // A folder from a peer service: live there, with a session there.
      if (remote) await this.services.ensureSession(remote);
      const note = await this.live.get(remote?.name ?? '').open(mount.id, mount.mountPath, path);
      this.renderLive();
      return note;
    } catch (e) {
      // Refused by the service: not live. Out of reach: the editor tries again later.
      const refused = e instanceof ApiError ? e.status < 500 : e instanceof Error && REFUSALS.has(e.message);
      if (refused) return null;
      throw e;
    }
  }

  /** The mount a vault path belongs to, with its path inside the mount. */
  private mountOf(path: string): { id: number; mountPath: string } | null {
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

  /**
   * The last text a note had in common with others: what it had with its
   * live document when it left live, or else its text at the last Sync now.
   */
  private async baseText(path: string): Promise<string | null> {
    const mount = this.mountOf(path);
    if (!mount) return null;
    const sha = this.settings.liveBases[path] ?? (await this.state.load(mount.id))?.files[mount.mountPath]?.sha;
    const bytes = sha ? await this.state.readBase(sha) : null;
    if (!bytes) return null;
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      return null;
    }
  }

  private async rememberBase(path: string, text: string): Promise<void> {
    const bytes = new TextEncoder().encode(text);
    const sha = await gitBlobSha(bytes);
    await this.state.writeBase(sha, bytes);
    this.settings.liveBases[path] = sha;
    await this.saveSettings();
  }

  private liveEnded(note: LiveNote, reason: EndReason): void {
    if (reason === 'gone') new Notice(`${note.path} was renamed or deleted elsewhere. It is no longer live.`);
    if (reason === 'revoked') new Notice(`${note.path} is no longer live: you no longer have access to it.`);
    this.renderLive();
  }

  /** The status of the active note: live, read only, and who else is in it. */
  private renderLive(): void {
    const path = this.app.workspace.getActiveFile()?.path;
    const note = path ? this.live.find(path) : null;
    let text = '';
    if (note) {
      const others = note.others();
      const mode = note.mode === 'ro' ? ', read only' : '';
      text = `Live${others.length > 0 ? ` with ${others.join(', ')}` : ''}${mode}`;
    }
    this.liveEl.setText(text ? `● ${text}` : '');
    // Obsidian mobile has no status bar: the note's header carries it there.
    if (Platform.isMobile) this.renderLiveAction(text);
  }

  /** Mobile: an icon in the active note's header while it is live; tapping it says who else is in it. */
  private liveAction: { view: MarkdownView; el: HTMLElement; text: string } | null = null;

  private renderLiveAction(text: string): void {
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (this.liveAction && (!text || this.liveAction.view !== view)) {
      this.liveAction.el.remove();
      this.liveAction = null;
    }
    if (!text || !view) return;
    if (!this.liveAction) {
      const action = { view, el: null as unknown as HTMLElement, text };
      action.el = view.addAction('users', text, () => new Notice(action.text));
      this.liveAction = action;
    }
    this.liveAction.text = text;
    this.liveAction.el.setAttribute('aria-label', text);
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }

  private renderStatus(text?: string): void {
    if (text) {
      this.statusEl.setText(`Vault Colab: ${text}`);
      return;
    }
    const pause = this.syncPaused();
    const paused = !pause
      ? ''
      : pause.until === null
        ? ' · paused'
        : ` · paused until ${new Date(pause.until).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
    if (!this.settings.token) this.statusEl.setText('Vault Colab: logged out');
    else if (this.lastSync) {
      const unsaved = this.unsaved > 0 ? ` · ${this.unsaved} unsaved` : '';
      this.statusEl.setText(`Vault Colab: synced ${this.lastSync.toLocaleTimeString()}${unsaved}${paused}`);
    } else this.statusEl.setText(`Vault Colab: not synced yet${paused}`);
  }

  /** The pause of automatic sync, while it lasts (TODO: Settings, "Pause automatic sync"). */
  private syncPaused(): { until: number | null } | null {
    const pause = this.settings.autoSyncPause;
    if (pause?.until != null && pause.until <= Date.now()) return null;
    return pause;
  }

  setSendDelay(seconds: number): void {
    this.auto.setChangeDelay(seconds * 1000);
  }

  async pauseSync(ms: number | null): Promise<void> {
    this.settings.autoSyncPause = { until: ms === null ? null : Date.now() + ms };
    await this.saveSettings();
    this.resumeLater();
    this.renderStatus();
    new Notice(
      ms === null
        ? 'Vault Colab: automatic sync is paused until you resume it. Sync now and Save still sync.'
        : 'Vault Colab: automatic sync is paused for an hour. Sync now and Save still sync.',
    );
  }

  async resumeSync(): Promise<void> {
    const was = this.syncPaused();
    this.settings.autoSyncPause = null;
    await this.saveSettings();
    this.resumeLater();
    this.renderStatus();
    if (was) new Notice('Vault Colab: automatic sync is on again.');
    this.auto.now();
  }

  private resumeTimer: number | null = null;

  /** When a pause for a time ends, sync at once rather than at the next timer. */
  private resumeLater(): void {
    if (this.resumeTimer !== null) window.clearTimeout(this.resumeTimer);
    this.resumeTimer = null;
    const until = this.settings.autoSyncPause?.until;
    if (until == null) return;
    this.resumeTimer = window.setTimeout(
      () => {
        this.resumeTimer = null;
        this.settings.autoSyncPause = null;
        void this.saveSettings();
        this.renderStatus();
        this.auto.now();
      },
      Math.max(0, until - Date.now()),
    );
  }

  /** The status bar's menu: the unsaved changes, syncing and saving, and the pause. */
  private statusMenu(e: MouseEvent): void {
    const menu = new Menu();
    menu.addItem((i) => i.setTitle('Show unsaved changes').onClick(() => void this.showUnsaved()));
    menu.addItem((i) => i.setTitle('Sync now').onClick(() => void this.syncNow()));
    menu.addItem((i) => i.setTitle('Save').onClick(() => void this.saveNow()));
    if (this.settings.autoSync) {
      menu.addSeparator();
      if (this.syncPaused())
        menu.addItem((i) => i.setTitle('Resume automatic sync').onClick(() => void this.resumeSync()));
      else {
        menu.addItem((i) =>
          i.setTitle('Pause automatic sync for an hour').onClick(() => void this.pauseSync(60 * 60_000)),
        );
        menu.addItem((i) =>
          i.setTitle('Pause automatic sync until turned on again').onClick(() => void this.pauseSync(null)),
        );
      }
    }
    menu.showAtMouseEvent(e);
  }

  private async refreshMe(): Promise<MeResponse | null> {
    try {
      this.me = await this.api.me();
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) await this.forgetSession();
      return null;
    }
    this.services.setVault(this.currentVault());
    this.updateRemoteEvents();
    return this.me;
  }

  currentVault(): VaultInfo | null {
    return this.me?.vaults.find((v) => v.id === this.settings.vaultId) ?? null;
  }

  private async forgetSession(): Promise<void> {
    this.live.closeAll();
    this.events.stop();
    this.stopRemoteEvents();
    this.services.forget();
    this.settings.token = null;
    this.api.token = null;
    this.me = null;
    await this.saveSettings();
    this.renderStatus();
  }

  // --- peer services (federation) -----------------------------------------------

  /** Every events socket's state, '' for home: automatic sync waits for events only when all are up. */
  private eventsConnected(service: string, up: boolean): void {
    this.eventsUp.set(service, up);
    this.auto.eventsConnected([...this.eventsUp.values()].every(Boolean));
  }

  private wakeEvents(fresh: boolean): void {
    this.events.wake(fresh);
    for (const e of this.remoteEvents.values()) e.wake(fresh);
  }

  /** An events socket per peer service the vault has remote mounts at, once there is a session there. */
  private updateRemoteEvents(): void {
    const wanted = new Set(this.settings.token ? this.services.services().map((s) => s.name) : []);
    for (const [name, client] of this.remoteEvents) {
      if (wanted.has(name)) continue;
      client.stop();
      this.remoteEvents.delete(name);
      this.eventsUp.delete(name);
    }
    for (const name of wanted) {
      if (this.remoteEvents.has(name) || !this.settings.remoteSessions[name]?.token) continue;
      const client = new EventsClient({
        serviceUrl: () => this.settings.remoteSessions[name]?.url ?? '',
        token: () => this.settings.remoteSessions[name]?.token ?? null,
        // Its mount ids are the peer's: the device knows them by their ids at home.
        changed: (mounts) =>
          void this.remoteChanged(
            mounts.flatMap((m) => {
              const id = this.services.homeId(name, m.id);
              return id === undefined ? [] : [{ id, head: m.head }];
            }),
          ),
        connected: (up) => this.eventsConnected(name, up),
      });
      this.remoteEvents.set(name, client);
      this.eventsConnected(name, false);
      client.start();
    }
  }

  /** A new session at a peer service: its events socket starts again with it. */
  private remoteRenewed(service: string): void {
    const client = this.remoteEvents.get(service);
    if (client) {
      client.stop();
      client.start();
    } else this.updateRemoteEvents();
  }

  private stopRemoteEvents(): void {
    for (const [name, client] of this.remoteEvents) {
      client.stop();
      this.eventsUp.delete(name);
    }
    this.remoteEvents.clear();
  }

  // --- account -----------------------------------------------------------

  async logIn(): Promise<void> {
    const input = await new LoginModal(this.app, this.settings.serviceUrl, this.settings.username).ask();
    if (!input) return;
    this.api.baseUrl = input.serviceUrl.replace(/\/+$/, '');
    this.api.token = null;
    try {
      if (input.invite) {
        await this.api.register({
          invite: input.invite,
          username: input.username,
          password: input.password,
          author_name: input.authorName || input.username,
        });
      }
      const { token, user } = await this.api.login(input.username, input.password, this.settings.deviceName);
      this.api.token = token;
      // Sessions at peer services were the last login's.
      this.stopRemoteEvents();
      this.services.forget();
      Object.assign(this.settings, { serviceUrl: this.api.baseUrl, username: user.username, token });
      await this.saveSettings();
      this.events.stop();
      this.events.start();
      await this.chooseVault();
    } catch (e) {
      new Notice(`${input.invite ? 'Creating the account' : 'Login'} failed: ${message(e)}`, 10_000);
    }
    this.renderStatus();
  }

  async createInvite(): Promise<void> {
    const me = await this.refreshMe();
    if (!me) {
      new Notice('Log in to Vault Colab first.');
      return;
    }
    if (!me.user.is_admin) {
      new Notice('Only the admin can create invites.');
      return;
    }
    try {
      const invite = await this.api.createInvite();
      await new InviteModal(this.app, invite.token, invite.expires_at).ask();
    } catch (e) {
      new Notice(`Could not create an invite: ${message(e)}`);
    }
  }

  /** Design doc: sessions. Lists this user's devices and ends one, e.g. a lost phone's. */
  async manageSessions(): Promise<void> {
    if (!this.settings.token) {
      new Notice('Log in to Vault Colab first.');
      return;
    }
    try {
      const choice = await new SessionsModal(this.app, await this.api.sessions()).ask();
      if (!choice) return;
      if (choice.current) {
        await this.logOut();
        return;
      }
      await this.api.endSession(choice.id);
      new Notice(`${choice.device_name} is logged out.`);
    } catch (e) {
      new Notice(`Could not change the sessions: ${message(e)}`);
    }
  }

  async logOut(): Promise<void> {
    try {
      // Sessions at peer services first: they came from this one.
      await this.services.logout();
      if (this.settings.token) await this.api.logout();
    } catch {
      // the session is forgotten locally either way
    }
    await this.forgetSession();
  }

  async chooseVault(): Promise<void> {
    const me = await this.refreshMe();
    if (!me) return;
    const choice = await new VaultPickerModal(this.app, me.vaults, this.app.vault.getName()).ask();
    if (!choice) return;
    this.settings.vaultId = 'id' in choice ? choice.id : (await this.api.createVault(choice.create)).id;
    await this.saveSettings();
    const vault = (await this.refreshMe())?.vaults.find((v) => v.id === this.settings.vaultId);
    if (vault && !vault.mounts.some((m) => m.kind === 'root')) {
      const ok = await new ConfirmModal(
        this.app,
        'This vault has no repo yet. Connect one now? Without it only folders shared with you sync.',
        'Connect a repo',
      ).ask();
      if (ok) await this.connectRepo();
    }
    // A vault chosen: its first sync need not wait for a timer.
    this.auto.now();
  }

  async connectRepo(): Promise<void> {
    if (!this.requireVault()) return;
    const input = await new ConnectRepoModal(this.app).ask();
    if (!input) return;
    try {
      const body: Parameters<ApiClient['createRepo']>[0] = {
        url: input.url,
        branch: input.branch,
        auth_kind: input.authKind,
      };
      if (input.authKind === 'https') Object.assign(body, { username: input.username, token: input.token });
      const repo = await this.api.createRepo(body);
      if (repo.public_key && !(await new DeployKeyModal(this.app, repo.public_key).ask())) {
        await this.refreshMe();
        new Notice('The repo is connected but not verified. Verify it from the settings when the key is added.');
        return;
      }
      await this.verifyAndAttach(repo.id);
    } catch (e) {
      new Notice(`Could not connect the repo: ${message(e)}`, 10_000);
    }
  }

  /**
   * Verify a repo. When its history no longer contains what the service last
   * saw, as after a move to another host, ask before taking it (design doc:
   * Repo moves to another host). False when the owner declined.
   */
  async verifyRepo(repoId: number): Promise<boolean> {
    try {
      await this.api.verifyRepo(repoId);
      return true;
    } catch (e) {
      if (!(e instanceof ApiError && e.code === 'history_mismatch')) throw e;
      const ok = await new ConfirmModal(
        this.app,
        `This repo's history is not the one Vault Colab last synced: ${e.message}. ` +
          'If you take it, every device and every shared folder treats the difference as changes made on the host: ' +
          'files missing from it are deleted at the next sync. Usually the old history should be pushed to the new ' +
          'host first. Take this repo as it is?',
        'Take it as it is',
      ).ask();
      if (!ok) {
        new Notice('The repo stays unverified, and nothing syncs with it until it is verified.', 10_000);
        await this.refreshMe();
        return false;
      }
      await this.api.verifyRepo(repoId, true);
      return true;
    }
  }

  /** This vault's repo, or the last one connected but not verified yet. */
  managedRepo(): RepoInfo | null {
    const root = this.currentVault()?.mounts.find((m) => m.kind === 'root');
    const repos = this.me?.repos ?? [];
    if (root) return repos.find((r) => r.id === root.repo_id) ?? null;
    return repos.findLast((r) => r.state === 'unverified') ?? null;
  }

  /** Design doc: Co-owners, and "Repo moves to another host". */
  async manageRepo(): Promise<void> {
    if (!this.requireVault() || !(await this.refreshMe())) return;
    const repo = this.managedRepo();
    if (!repo) {
      new Notice("This vault has no repo. Use Connect this vault's repo.");
      return;
    }
    const action = await new ManageRepoModal(this.app, repo, this.me!.user.username).ask();
    if (!action) return;
    try {
      switch (action.kind) {
        case 'move': {
          const { kind: _, ...move } = action;
          const moved = await this.api.updateRepo(repo.id, move);
          // An SSH repo keeps its deploy key: the owner adds the same key on the new host.
          if (moved.public_key && !(await new DeployKeyModal(this.app, moved.public_key).ask())) break;
          if (await this.verifyRepo(repo.id)) new Notice('The repo is verified at its new location.');
          break;
        }
        case 'rotate-key': {
          const ok = await new ConfirmModal(
            this.app,
            'The service makes a new deploy key. Nothing syncs with this repo until the new key is added on the host and verified. Remove the old key there afterwards.',
            'Make a new key',
          ).ask();
          if (!ok) return;
          const rotated = await this.api.updateRepo(repo.id, { rotate_key: true });
          if (rotated.public_key && (await new DeployKeyModal(this.app, rotated.public_key).ask())) {
            if (await this.verifyRepo(repo.id)) new Notice('The new deploy key works.');
          }
          break;
        }
        case 'token':
          await this.api.updateRepo(repo.id, { username: action.username, token: action.token });
          if (await this.verifyRepo(repo.id)) new Notice('The new token works.');
          break;
        case 'size-step': {
          const step = Math.max(1024 ** 2, Math.round(action.gib * 1024 ** 3));
          const updated = await this.api.updateRepo(repo.id, { size_alert_step: step });
          this.settings.sizeWarned[repo.id] = Math.floor((updated.size_bytes ?? 0) / step);
          await this.saveSettings();
          new Notice(`Owners are warned at every ${action.gib} GiB.`);
          break;
        }
        case 'autosave': {
          const minutes = Math.min(7 * 24 * 60, Math.max(10, Math.round(action.hours * 60)));
          await this.api.updateRepo(repo.id, {
            autosave: action.mode,
            ...(action.mode === 'idle' ? { autosave_idle_minutes: minutes } : {}),
          });
          const hours = minutes / 60;
          new Notice(
            action.mode === 'night'
              ? 'Changes nobody saved are saved every night.'
              : action.mode === 'idle'
                ? `Changes nobody saved are saved once nobody changed anything for ${hours} ${hours === 1 ? 'hour' : 'hours'}.`
                : 'Changes nobody saved stay unsaved until someone saves.',
          );
          break;
        }
        case 'ignore': {
          await this.api.updateRepo(repo.id, { ignore: action.text });
          new Notice("The repo's ignore list is saved. Devices leave those paths out from their next sync.");
          this.auto.now();
          break;
        }
        case 'add-owner': {
          // Design doc: Co-owners. Full rights include the plugins this vault runs.
          const ok = await new ConfirmModal(
            this.app,
            `${action.username} gets every right you have on this repo: reading and changing every file, sharing its folders, changing its location and credential, and removing other owners, you included. The repo also holds this vault's plugins, so ${action.username} can change the code Obsidian runs on your devices. Add an owner only if you trust them with all of that.`,
            `Make ${action.username} an owner`,
          ).ask();
          if (!ok) return;
          await this.api.addOwner(repo.id, action.username);
          new Notice(`${action.username} is an owner of the repo now.`);
          break;
        }
        case 'remove-owner': {
          const self = action.username === this.me!.user.username;
          const ok = await new ConfirmModal(
            this.app,
            self
              ? 'You stop owning this repo. This vault stops syncing with it; your files stay on this device.'
              : `${action.username} stops owning this repo, and their vaults stop syncing with it.`,
            'Remove',
          ).ask();
          if (!ok) return;
          await this.api.removeOwner(repo.id, action.username);
          new Notice(`${action.username} is no longer an owner.`);
          break;
        }
        case 'disconnect': {
          const ok = await new ConfirmModal(
            this.app,
            `Disconnect ${repo.url}? The service forgets it and its credential, for every owner, and no vault syncs with it any more. Files stay on the devices, and the repo stays on its host. Remove the deploy key or token there too.`,
            'Disconnect',
          ).ask();
          if (!ok) return;
          await this.api.deleteRepo(repo.id);
          new Notice('The repo is disconnected.');
          break;
        }
      }
    } catch (e) {
      const hint = e instanceof ApiError && e.code === 'repo_shared' ? ' Use Manage shares to stop sharing.' : '';
      new Notice(`Could not change the repo: ${message(e)}.${hint}`, 10_000);
    }
    await this.refreshMe();
  }

  /** Verify a repo and make it this vault's root (design doc: Connecting a repo, steps 4 and 5). */
  async verifyAndAttach(repoId: number): Promise<void> {
    if (!(await this.verifyRepo(repoId))) return;
    await this.api.setRoot(this.settings.vaultId!, repoId);
    await this.refreshMe();
    new Notice(
      this.settings.autoSync
        ? 'Repo connected. This vault uploads now; Save commits it.'
        : 'Repo connected. Run Sync now to upload this vault, and Save to commit it.',
    );
    this.auto.now();
  }

  private requireVault(): boolean {
    if (!this.settings.token) {
      new Notice('Log in to Vault Colab first.');
      return false;
    }
    if (this.settings.vaultId === null) {
      new Notice('Choose which vault this is first, in the Vault Colab settings.');
      return false;
    }
    return true;
  }

  // --- sharing -----------------------------------------------------------

  async shareFolder(path: string): Promise<void> {
    if (!this.requireVault()) return;
    const vault = (await this.refreshMe()) && this.currentVault();
    const root = vault?.mounts.find((m) => m.kind === 'root');
    const top = path.split('/')[0];
    if (!root || vault?.mounts.some((m) => (m.kind === 'share' || m.kind === 'remote') && m.name === top)) {
      new Notice('Only folders in your own repo can be shared.');
      return;
    }
    // Users of peer services, if any; the dialog works without them.
    const peerUsers = await this.api.peerUsers().then(
      (r) => r.users,
      () => [],
    );
    const input = await new ShareModal(this.app, path, peerUsers).ask();
    if (!input?.recipient) return;
    try {
      await this.api.createShare(root.repo_id!, path, input.recipient, input.mode);
      new Notice(`Shared ${path} with ${input.recipient}.`);
      await this.refreshMe();
    } catch (e) {
      const hint =
        e instanceof ApiError && e.code === 'folder_not_found' ? ' Sync first, so the folder exists in the repo.' : '';
      new Notice(`Could not share: ${message(e)}.${hint}`, 10_000);
    }
  }

  async acceptShares(): Promise<void> {
    if (!this.requireVault()) return;
    const me = await this.refreshMe();
    if (!me) return;
    const mounts = this.currentVault()?.mounts ?? [];
    const mounted = new Set(mounts.map((m) => m.share_id));
    const mountedOffers = new Set(mounts.map((m) => m.offer_id));
    const choice = await new AcceptSharesModal(this.app, [
      ...me.shares_offered.filter((s) => s.state !== 'revoked' && !mounted.has(s.id)),
      // From users of peer services; their ids are the offers', not shares'.
      ...(me.remote_offers ?? []).filter((o) => !mountedOffers.has(o.id)).map((o) => ({ ...o, remote: true })),
    ]).ask();
    if (!choice) return;
    try {
      if (choice.remote) await this.api.mountOffer(choice.shareId, this.settings.vaultId!, choice.name);
      else await this.api.mountShare(choice.shareId, this.settings.vaultId!, choice.name);
      await this.refreshMe();
      await this.syncNow();
    } catch (e) {
      new Notice(`Could not add the folder: ${message(e)}`, 10_000);
    }
  }

  async manageShares(): Promise<void> {
    const me = await this.refreshMe();
    if (!me) {
      new Notice('Log in to Vault Colab first.');
      return;
    }
    const action = await new ManageSharesModal(
      this.app,
      me.shares_owned.filter((s) => s.state !== 'revoked'),
      [
        ...me.shares_offered.filter((s) => s.state !== 'revoked'),
        ...(me.remote_offers ?? []).map((o) => ({ ...o, remote: true })),
      ],
    ).ask();
    if (!action) return;
    try {
      if (action.kind === 'mode') {
        await this.api.setShareMode(action.shareId, action.mode);
        new Notice(action.mode === 'ro' ? 'The share is read only now.' : 'The recipient can edit again.');
      } else if (action.kind === 'leave' && action.remote) {
        await this.api.leaveOffer(action.shareId);
        new Notice('Left the share. Sync to remove the folder from this vault.');
      } else {
        await this.api.deleteShare(action.shareId);
        new Notice(
          action.kind === 'stop'
            ? 'Stopped sharing. The folder leaves their vault at their next sync.'
            : 'Left the share. Sync to remove the folder from this vault.',
        );
      }
      await this.refreshMe();
    } catch (e) {
      new Notice(`Could not change the share: ${message(e)}`);
    }
  }

  showConflicts(): void {
    const conflicts = this.app.vault.getFiles().filter((f) => CONFLICT.test(f.path));
    if (conflicts.length === 0) {
      new Notice('No conflict copies in this vault.');
      return;
    }
    new Notice(`Conflict copies:\n${conflicts.map((f) => f.path).join('\n')}`, 15_000);
    void this.app.workspace.getLeaf(true).openFile(conflicts[0]!);
  }

  /** Design doc: Rules for edge cases, the three rename rows. */
  private async onRename(file: TAbstractFile, oldPath: string): Promise<void> {
    const vault = this.currentVault();
    const shareMounts = vault?.mounts.filter((m) => m.kind === 'share' || m.kind === 'remote') ?? [];
    const oldTop = oldPath.split('/')[0]!;
    const mount = shareMounts.find((m) => m.name === oldTop);

    if (mount && oldPath === oldTop && file instanceof TFolder) {
      if (file.path.includes('/')) {
        new Notice('A shared folder has to stay at the top level of the vault.');
        await this.app.fileManager.renameFile(file, oldPath);
        return;
      }
      try {
        await this.api.renameMount(mount.id, file.path);
        await this.refreshMe();
      } catch (e) {
        new Notice(`Could not rename the shared folder: ${message(e)}`);
        await this.app.fileManager.renameFile(file, oldPath);
      }
      return;
    }
    // Children of a renamed mount folder move with it; nothing changes remotely.
    // The cached name may be the old or the new one, depending on event order.
    const newTop = file.path.split('/')[0]!;
    const rest = (p: string) => p.slice(p.indexOf('/') + 1);
    const mountNames = new Set(shareMounts.map((m) => m.name));
    if (
      oldPath.includes('/') &&
      oldTop !== newTop &&
      rest(oldPath) === rest(file.path) &&
      (mountNames.has(oldTop) || mountNames.has(newTop))
    ) {
      return;
    }

    const rootRepo = vault?.mounts.find((m) => m.kind === 'root')?.repo_id;
    const shared = (this.me?.shares_owned ?? []).filter(
      (s) => s.repo_id === rootRepo && (s.state === 'offered' || s.state === 'active'),
    );
    if (file instanceof TFolder && shared.some((s) => s.path.startsWith(`${oldPath}/`))) {
      new Notice('This folder is shared. Unshare it before renaming or moving it.');
      await this.app.fileManager.renameFile(file, oldPath);
      return;
    }

    if (file instanceof TFile) {
      this.settings.pendingRenames = recordRename(this.settings.pendingRenames, oldPath, file.path);
      await this.saveSettings();
    }
  }

  // --- sync ------------------------------------------------------------------

  /** Sync now, as the command does: with a notice of what happened. */
  async syncNow(): Promise<void> {
    if (!this.requireVault()) return;
    await this.sync(false);
  }

  private current: Promise<string[] | null> | null = null;

  /**
   * One sync of every mount, after any that is running; `quiet` for
   * automatic sync, which shows a notice only for something new. Answers the
   * vault paths it wrote, or null when it failed.
   */
  async sync(quiet: boolean): Promise<string[] | null> {
    while (this.current) await this.current.catch(() => null);
    this.current = this.runSync(quiet);
    try {
      return await this.current;
    } finally {
      this.current = null;
    }
  }

  /** Notices of a quiet sync that were shown already, so that each shows once. */
  private readonly shownQuietly = new Set<string>();

  private notify(quiet: boolean, text: string, duration?: number): void {
    if (quiet) {
      if (this.shownQuietly.has(text)) return;
      this.shownQuietly.add(text);
    } else {
      this.shownQuietly.clear();
    }
    new Notice(text, duration);
  }

  private async runSync(quiet: boolean): Promise<string[] | null> {
    if (!this.settings.token || this.settings.vaultId === null) return null;
    this.renderStatus('syncing…');
    let ok = false;
    try {
      const me = await this.refreshMe();
      const vault = me && this.currentVault();
      if (!me || !vault) {
        this.notify(
          quiet,
          me
            ? 'The vault chosen for this device no longer exists. Choose another in the settings.'
            : 'Could not reach Vault Colab.',
        );
        return null;
      }
      // Renames that arrive while this runs are appended after these.
      const synced = this.settings.pendingRenames.length;
      const contexts = mountContexts(vault, {
        configDir: this.app.vault.configDir,
        pluginDir: this.pluginDir,
        username: me.user.username,
        renames: [...this.settings.pendingRenames],
        limits: syncLimits(me.limits),
        deviceMaxFileBytes: this.settings.maxFileMib === null ? null : this.settings.maxFileMib * 1024 ** 2,
        live: (path) => this.live.find(path) !== null,
        ignored: (p) => this.ignored(p),
        liveBase: (p) => this.settings.liveBases[p] ?? null,
      });

      const results: MountResult[] = [];
      const errors: string[] = [];
      const unfinished = new Set<number>();
      for (const ctx of contexts) {
        const label = ctx.folder === '' ? 'vault' : ctx.folder.slice(0, -1);
        this.renderStatus(`syncing ${label}…`);
        try {
          const r = await this.engine.syncMount(ctx);
          if (r.gone) {
            await this.api.deleteMount(ctx.id);
            this.notify(quiet, `${label} is no longer shared with you.`);
          }
          if (r.paused) {
            unfinished.add(ctx.id);
            this.notify(quiet, this.pausedText(label, ctx.id, r.paused, vault), 15_000);
          }
          if (r.noPush > 0) {
            unfinished.add(ctx.id);
            this.notify(quiet, this.noPushText(label, ctx.id, r.noPush, me), 20_000);
          }
          results.push(r);
        } catch (e) {
          unfinished.add(ctx.id);
          errors.push(`${label}: ${message(e)}`);
        }
      }
      this.settings.pendingRenames = renamesToKeep(this.settings.pendingRenames, synced, contexts, unfinished);
      // A mount that synced has a newer base than the live ones.
      for (const path of Object.keys(this.settings.liveBases)) {
        const mount = this.mountOf(path);
        if (!mount || !unfinished.has(mount.id)) delete this.settings.liveBases[path];
      }
      await this.saveSettings();
      await this.collectBases(contexts.map((c) => c.id));
      this.report(results, errors, this.limits(me).maxFileBytes, quiet);
      await this.sizeAlerts(me);
      await this.historyAlerts(me);
      const broken = ((await this.refreshMe())?.shares_owned ?? []).filter((s) => s.state === 'broken');
      if (broken.length > 0) {
        this.notify(
          quiet,
          `Shared folders missing from your repo, so their recipients are paused:\n${broken
            .map((s) => `${s.path} (with ${s.recipient})`)
            .join('\n')}\nRestore the folder, or stop sharing it in Manage shares.`,
          20_000,
        );
      }
      this.lastSync = new Date();
      ok = errors.length === 0;
      await this.refreshUnsaved();

      const configDir = `${this.app.vault.configDir}/`;
      if (results.some((r) => r.changedLocally.some((p) => p.startsWith(configDir)))) {
        const reload = await new ConfirmModal(
          this.app,
          'Settings or plugins changed on another device. Obsidian reads most of them only at startup.',
          'Reload Obsidian',
        ).ask();
        if (reload)
          (this.app as App & { commands: { executeCommandById(id: string): void } }).commands.executeCommandById(
            'app:reload',
          );
      }
      return results.flatMap((r) => r.changedLocally);
    } catch (e) {
      this.notify(quiet, `Sync failed: ${message(e)}`, 10_000);
      return null;
    } finally {
      this.renderStatus(ok || !quiet ? undefined : 'not synced, see Sync now');
    }
  }

  /** The vault's unsaved count, for the status bar; false when the service can't be reached. */
  private async refreshUnsaved(): Promise<boolean> {
    if (!this.settings.token || this.settings.vaultId === null) return false;
    try {
      const mounts = await this.services.heads(this.settings.vaultId);
      this.unsaved = mounts.reduce((n, m) => n + m.unsaved, 0);
      this.renderStatus();
      return true;
    } catch {
      return false;
    }
  }

  /**
   * An event: these mounts' working copies moved. Sync when one of this
   * vault's moved past what this device last synced; its own changes come
   * back as events too, and stop here.
   */
  private async remoteChanged(mounts: { id: number; head: string | null }[]): Promise<void> {
    const vault = this.currentVault();
    for (const m of mounts) {
      if (vault && !vault.mounts.some((x) => x.id === m.id)) continue;
      if ((await this.state.load(m.id))?.head !== m.head) {
        this.auto.remoteChanged();
        return;
      }
    }
  }

  /** Automatic sync's check: has another device's change moved a mount's working copy? */
  private async moved(): Promise<boolean> {
    if (!this.settings.token || this.settings.vaultId === null) return false;
    const mounts = await this.services.heads(this.settings.vaultId);
    this.unsaved = mounts.reduce((n, m) => n + m.unsaved, 0);
    this.renderStatus();
    for (const m of mounts) {
      const state = await this.state.load(m.id);
      // Never synced on this device, or moved since: an empty repo's head is null, and still wants a first sync.
      if (!state || state.head !== m.head) return true;
    }
    return false;
  }

  /**
   * Save: sync, then commit every mount's unsaved changes to its repo
   * (design doc: Working copy and Save).
   */
  async saveNow(): Promise<void> {
    if (!this.requireVault()) return;
    let commitMessage: string | undefined;
    if (this.settings.askSaveMessage) {
      const asked = await new SaveMessageModal(this.app).ask();
      if (!asked) return;
      commitMessage = asked.message;
    }
    if ((await this.sync(true)) === null) {
      new Notice('Not saved: the sync before it failed. Try Sync now to see why.', 10_000);
      return;
    }
    const vault = this.currentVault();
    if (!vault) return;
    let saved = 0;
    const errors: string[] = [];
    try {
      for (const m of await this.services.heads(vault.id)) {
        const mount = vault.mounts.find((x) => x.id === m.id);
        if (m.unsaved === 0 || !mount || mount.mode === 'ro') continue;
        const label = mount.kind === 'root' ? 'vault' : mount.name!;
        try {
          saved += (await this.services.save(m.id, commitMessage ? { message: commitMessage } : undefined)).saved;
        } catch (e) {
          errors.push(`${label}: ${message(e)}`);
        }
      }
    } catch (e) {
      errors.push(message(e));
    }
    await this.refreshUnsaved();
    if (errors.length > 0) new Notice(`Not everything was saved:\n${errors.join('\n')}`, 15_000);
    else
      new Notice(
        saved > 0 ? `Vault Colab: saved ${saved} ${saved === 1 ? 'file' : 'files'}.` : 'Vault Colab: nothing to save.',
      );
  }

  /**
   * What the next Save commits: every unsaved file of the vault, with its
   * diff, to save a choice of them or put them back as on the branch (TODO:
   * Features). Syncs first, so this device's own changes are in the list.
   */
  async showUnsaved(): Promise<void> {
    if (!this.requireVault()) return;
    await this.sync(true);
    const vault = this.currentVault();
    if (!vault) return;
    const groups: UnsavedGroup[] = [];
    try {
      for (const m of await this.services.heads(vault.id)) {
        const mount = vault.mounts.find((x) => x.id === m.id);
        if (!mount || m.unsaved === 0) continue;
        const root = mount.kind === 'root';
        const group: UnsavedGroup = {
          mountId: m.id,
          label: root ? 'This vault' : mount.name!,
          folder: root ? '' : `${mount.name}/`,
          readOnly: mount.mode === 'ro',
          files: [],
        };
        try {
          group.files = (await this.services.unsaved(m.id)).files;
        } catch (e) {
          group.error = message(e);
        }
        groups.push(group);
      }
    } catch (e) {
      new Notice(`Vault Colab: the unsaved changes could not be listed: ${message(e)}`, 10_000);
      return;
    }
    const action = await new UnsavedModal(this.app, groups, (group, file) =>
      preview(file, (sha) => this.services.blob(group.mountId, sha)),
    ).ask();
    if (action) await this.actOnUnsaved(action, groups);
  }

  private async actOnUnsaved(action: UnsavedAction, groups: UnsavedGroup[]): Promise<void> {
    const count = [...action.paths.values()].reduce((n, p) => n + p.length, 0);
    const files = `${count} ${count === 1 ? 'file' : 'files'}`;
    if (action.kind === 'revert') {
      const others = new Set<string>();
      const names: string[] = [];
      for (const g of groups) {
        const ticked = new Set(action.paths.get(g.mountId) ?? []);
        for (const f of g.files) {
          if (!ticked.has(f.path)) continue;
          names.push(g.folder + f.path);
          for (const c of f.changed_by) if (c.username !== this.settings.username) others.add(c.username);
        }
      }
      const listed = names.slice(0, 10).join(', ') + (names.length > 10 ? ` and ${names.length - 10} more` : '');
      const theirs = others.size > 0 ? ` That includes changes by ${[...others].sort().join(', ')}.` : '';
      const ok = await new ConfirmModal(
        this.app,
        `Revert ${files} to the version in Git: ${listed}? Their unsaved changes are thrown away on every device.` +
          `${theirs} This cannot be undone.`,
        'Revert',
      ).ask();
      if (!ok) return;
    }
    let done = 0;
    const errors: string[] = [];
    for (const [mountId, paths] of action.paths) {
      const label = groups.find((g) => g.mountId === mountId)?.label ?? 'a folder';
      try {
        done +=
          action.kind === 'save'
            ? (await this.services.save(mountId, { paths, ...(action.message ? { message: action.message } : {}) }))
                .saved
            : (await this.services.revert(mountId, { paths })).reverted;
      } catch (e) {
        errors.push(`${label}: ${message(e)}`);
      }
    }
    // This device takes the reverted versions now, not at the next event.
    if (action.kind === 'revert') await this.sync(true);
    await this.refreshUnsaved();
    const verb = action.kind === 'save' ? 'saved' : 'reverted';
    if (errors.length > 0) new Notice(`Not everything was ${verb}:\n${errors.join('\n')}`, 15_000);
    else new Notice(`Vault Colab: ${verb} ${done} ${done === 1 ? 'file' : 'files'}.`);
  }

  private pausedText(label: string, mountId: number, reason: PauseReason, vault: VaultInfo): string {
    const mount = vault.mounts.find((m) => m.id === mountId);
    if (reason === 'share_broken') {
      const by = mount?.shared_by ?? 'its owner';
      return `${label} is paused: the folder is missing from ${by}'s vault. Your copy stays as it is until it is back.`;
    }
    if (mount?.kind === 'root') {
      return (
        "This vault's sync is paused: the repo's branch is gone from its host. Your files stay as they are. " +
        'Push the branch to the host again to resume.'
      );
    }
    return `${label} is paused: the owner's repo is missing its branch. Your copy stays as it is until it is back.`;
  }

  /**
   * Design doc: "Push access lost". Owners learn which repo and what to do;
   * a recipient learns only whose folder it is, never where the repo lives.
   */
  private noPushText(label: string, mountId: number, changes: number, me: MeResponse): string {
    const mount = this.currentVault()?.mounts.find((m) => m.id === mountId);
    const held = `${changes} local change${changes === 1 ? ' was' : 's were'} not uploaded; pulling still works.`;
    if (mount?.kind === 'root') {
      const repo = me.repos.find((r) => r.id === mount.repo_id);
      return (
        `Vault Colab can no longer push to ${repo?.url ?? "this vault's repo"}. ${held} ` +
        'Check the deploy key or token on the Git host, then verify the repo in the Vault Colab settings.'
      );
    }
    return `${label}: ${mount?.shared_by ?? 'the owner'}'s repo no longer accepts changes. ${held} They have to fix its access.`;
  }

  /** The service's limits, with this device's own file size limit when it is lower. */
  private limits(me: MeResponse) {
    const service = syncLimits(me.limits);
    const own = this.settings.maxFileMib === null ? Infinity : this.settings.maxFileMib * 1024 ** 2;
    return { ...service, maxFileBytes: Math.min(service.maxFileBytes, own) };
  }

  private report(results: MountResult[], errors: string[], maxFileBytes: number, quiet: boolean): void {
    const sum = (k: 'pulled' | 'pushed' | 'merged' | 'deletedLocally' | 'readOnlyChanges') =>
      results.reduce((n, r) => n + r[k], 0);
    const conflicts = results.flatMap((r) => r.conflicts);
    const skipped = results.flatMap((r) => r.skipped);
    const parts = [`${sum('pulled')} pulled`, `${sum('pushed')} pushed`];
    if (sum('merged')) parts.push(`${sum('merged')} merged`);
    if (sum('deletedLocally')) parts.push(`${sum('deletedLocally')} deleted`);
    if (!quiet) this.notify(quiet, `Vault Colab: ${parts.join(', ')}.`);
    if (conflicts.length) this.notify(quiet, `Conflicts, both versions kept:\n${conflicts.join('\n')}`, 15_000);
    if (skipped.length) {
      const mib = Math.round((maxFileBytes / 1024 ** 2) * 10) / 10;
      const whose =
        this.me && maxFileBytes < syncLimits(this.me.limits).maxFileBytes ? "this device's" : "the service's";
      this.notify(quiet, `Skipped, larger than ${whose} limit of ${mib} MiB:\n${skipped.join('\n')}`, 15_000);
    }
    const collisions = results.flatMap((r) => r.caseCollisions);
    if (collisions.length) {
      this.notify(
        quiet,
        `Not synced, because their names differ only in letter case, which macOS and Windows cannot hold. Rename one of each:\n${collisions.join('\n')}`,
        20_000,
      );
    }
    const refused = results.flatMap((r) => r.refusedPaths);
    if (refused.length) {
      this.notify(
        quiet,
        `Not synced, because their paths are not allowed (a ".." or ".git" folder, or a backslash):\n${refused.join('\n')}`,
        20_000,
      );
    }
    if (sum('readOnlyChanges'))
      this.notify(quiet, `${sum('readOnlyChanges')} change(s) in read-only folders were not uploaded.`);
    if (errors.length) this.notify(quiet, `Some folders did not sync:\n${errors.join('\n')}`, 15_000);
  }

  /** Keep base content only for files some mount still references. */
  private async collectBases(mountIds: number[]): Promise<void> {
    const keep = new Set<string>();
    for (const id of mountIds) {
      const st = await this.state.load(id);
      for (const entry of Object.values(st?.files ?? {})) keep.add(entry.sha);
    }
    await this.state.gcBase(keep);
  }

  /** Design doc: Rules for edge cases, "Repo grows large". */
  private async sizeAlerts(me: MeResponse): Promise<void> {
    for (const repo of me.repos) {
      const level = Math.floor((repo.size_bytes ?? 0) / repo.size_alert_step);
      const warned = this.settings.sizeWarned[repo.id] ?? 0;
      if (level > warned) {
        const gib = ((repo.size_bytes ?? 0) / 1024 ** 3).toFixed(1);
        new Notice(`The repo ${repo.url} has grown to ${gib} GiB.`, 15_000);
        this.settings.sizeWarned[repo.id] = level;
        await this.saveSettings();
      }
    }
  }

  /**
   * A force push dropped files, which every device deleted: the owners hear
   * which, and the commit that still has them, once per device (design doc:
   * Rules for edge cases, "History rewritten").
   */
  private async historyAlerts(me: MeResponse): Promise<void> {
    for (const repo of me.repos) {
      const note = repo.state_detail;
      if (!note?.startsWith('history rewritten') || this.settings.historyWarned[repo.id] === note) continue;
      new Notice(`${repo.url}: ${note}`, 0);
      this.settings.historyWarned[repo.id] = note;
      await this.saveSettings();
    }
  }
}

const USER_GUIDE_URL = 'https://github.com/iCaotix/obsidian-vault-colab/blob/main/docs/user-guide.md';

class VaultColabSettingTab extends PluginSettingTab {
  private readonly plugin: VaultColabPlugin;

  constructor(app: App, plugin: VaultColabPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  override display(): void {
    const { containerEl } = this;
    containerEl.empty();
    const s = this.plugin.settings;
    const vault = this.plugin.currentVault();

    new Setting(containerEl)
      .setName('Account')
      .setDesc(s.token ? `Logged in to ${s.serviceUrl} as ${s.username}` : 'Not logged in')
      .addButton((b) =>
        s.token
          ? b.setButtonText('Log out').onClick(async () => {
              await this.plugin.logOut();
              this.display();
            })
          : b
              .setButtonText('Log in')
              .setCta()
              .onClick(async () => {
                await this.plugin.logIn();
                this.display();
              }),
      );

    new Setting(containerEl)
      .setName('Guide')
      .setDesc('Saving, commits from other Git clients, and what to do when something goes wrong.')
      .addButton((b) => b.setButtonText('Open the guide').onClick(() => window.open(USER_GUIDE_URL)));

    new Setting(containerEl)
      .setName('Device name')
      .setDesc('Shown in your session list. Takes effect at the next login.')
      .addText((t) =>
        t.setValue(s.deviceName).onChange(async (v) => {
          s.deviceName = v.trim() || DEFAULTS.deviceName;
          await this.plugin.saveSettings();
        }),
      );

    new Setting(containerEl)
      .setName('Automatic sync')
      .setDesc(
        'Sync by itself: shortly after a change, when someone else changed something, and every few minutes. ' +
          'Changes reach the others at once and are committed to the repo when someone saves. Off: only Save and Sync now sync.',
      )
      .addToggle((t) =>
        t.setValue(s.autoSync).onChange(async (v) => {
          s.autoSync = v;
          await this.plugin.saveSettings();
        }),
      );

    new Setting(containerEl)
      .setName('Delay before sending changes')
      .setDesc(
        'Seconds automatic sync waits after your last change before it sends your changes. Longer for attachments added in bursts, or a metered connection.',
      )
      .addText((t) => {
        t.inputEl.type = 'number';
        t.inputEl.min = '1';
        t.inputEl.max = '600';
        t.setValue(String(s.sendDelaySeconds)).onChange(async (v) => {
          const seconds = Number(v);
          if (!Number.isFinite(seconds) || seconds < 1 || seconds > 600) return;
          s.sendDelaySeconds = seconds;
          this.plugin.setSendDelay(seconds);
          await this.plugin.saveSettings();
        });
      });

    new Setting(containerEl)
      .setName('Largest file this device syncs')
      .setDesc(
        "In MiB; larger files stay where they are and are named after a sync. Empty: the service's limit. For a phone that skips videos and big PDFs. Obsidian's settings and plugins sync whatever their size.",
      )
      .addText((t) => {
        t.inputEl.type = 'number';
        t.inputEl.min = '1';
        t.setPlaceholder("the service's");
        t.setValue(s.maxFileMib === null ? '' : String(s.maxFileMib)).onChange(async (v) => {
          const mib = v.trim() === '' ? null : Number(v);
          if (mib !== null && (!Number.isFinite(mib) || mib <= 0)) return;
          s.maxFileMib = mib;
          await this.plugin.saveSettings();
        });
      });

    new Setting(containerEl)
      .setName('Ask for a message on Save')
      .setDesc(
        'Save asks for a commit message first. Off: the message says who saved how many files. Show unsaved changes always has the field.',
      )
      .addToggle((t) =>
        t.setValue(s.askSaveMessage).onChange(async (v) => {
          s.askSaveMessage = v;
          await this.plugin.saveSettings();
        }),
      );

    new Setting(containerEl)
      .setName('Live editing')
      .setDesc(
        'Open Markdown notes in your mounts are live: everyone in a note sees the others type, and the service takes the text within seconds, for the other devices and the next save. Takes effect for notes opened from now on.',
      )
      .addToggle((t) =>
        t.setValue(s.live).onChange(async (v) => {
          s.live = v;
          await this.plugin.saveSettings();
        }),
      );

    const ignore = new Setting(containerEl)
      .setName('Ignored files')
      .setDesc(
        'Never synced from or to this device, one pattern per line. "name" matches a file or folder at any depth, ' +
          '"folder/file" a path from the vault root, "folder/" a whole folder; * and ? match within a name, ** across folders. ' +
          'Files already in the repo stay there, untouched.',
      )
      .addTextArea((t) => {
        t.setValue(this.plugin.ignoreText).onChange(async (v) => {
          s.ignore = v;
          await this.plugin.saveSettings();
          problems.setText(ignoreProblems(v).join('\n'));
        });
        t.inputEl.rows = 6;
        t.inputEl.cols = 40;
      })
      .addExtraButton((b) =>
        b
          .setIcon('reset')
          .setTooltip('Restore the default list')
          .onClick(async () => {
            s.ignore = null;
            await this.plugin.saveSettings();
            this.display();
          }),
      );
    const problems = ignore.descEl.createDiv({
      cls: 'mod-warning',
      text: ignoreProblems(this.plugin.ignoreText).join('\n'),
    });

    if (!s.token) return;

    new Setting(containerEl)
      .setName('Devices')
      .setDesc('Where you are logged in. End the session of a device you no longer have.')
      .addButton((b) => b.setButtonText('Show').onClick(() => void this.plugin.manageSessions()));

    new Setting(containerEl)
      .setName('This vault')
      .setDesc(vault ? vault.name : 'Not chosen yet')
      .addButton((b) =>
        b.setButtonText('Choose').onClick(async () => {
          await this.plugin.chooseVault();
          this.display();
        }),
      );

    const root = vault?.mounts.find((m) => m.kind === 'root');
    const repo = this.plugin.me?.repos.find((r) => r.id === root?.repo_id);
    const repoRow = new Setting(containerEl)
      .setName('Repo')
      .setDesc(repo ? `${repo.url} (${repo.state})` : 'None: only folders shared with you sync');
    if (this.plugin.managedRepo()) {
      repoRow.addButton((b) =>
        b.setButtonText('Manage').onClick(async () => {
          await this.plugin.manageRepo();
          this.display();
        }),
      );
    }
    repoRow.addButton((b) =>
      b.setButtonText(repo ? 'Connect another' : 'Connect').onClick(async () => {
        await this.plugin.connectRepo();
        this.display();
      }),
    );
    // A repo connected but never verified is not the vault's root yet; offer to finish it.
    const pending = repo ?? (root ? undefined : this.plugin.me?.repos.findLast((r) => r.state === 'unverified'));
    if (pending && pending.state !== 'ok') {
      const setting = new Setting(containerEl)
        .setName('Verify the repo')
        .setDesc(`${pending.url} is ${pending.state}.`);
      if (pending.public_key) {
        setting.addButton((b) =>
          b.setButtonText('Copy deploy key').onClick(() => navigator.clipboard.writeText(pending.public_key!)),
        );
      }
      setting.addButton((b) =>
        b
          .setButtonText('Verify')
          .setCta()
          .onClick(async () => {
            try {
              if (root) {
                if (await this.plugin.verifyRepo(pending.id)) new Notice('Repo verified.');
              } else {
                await this.plugin.verifyAndAttach(pending.id);
              }
            } catch (e) {
              new Notice(`Verification failed: ${message(e)}`, 10_000);
            }
            this.display();
          }),
      );
    }

    new Setting(containerEl)
      .setName('Folders shared with you')
      .setDesc(
        vault?.mounts
          .filter((m) => m.kind === 'share' || m.kind === 'remote')
          .map((m) => `${m.name} from ${m.shared_by}${m.mode === 'ro' ? ' (read only)' : ''}`)
          .join(', ') || 'None',
      )
      .addButton((b) => b.setButtonText('Add').onClick(() => void this.plugin.acceptShares()));

    if (this.plugin.me?.user.is_admin) {
      new Setting(containerEl)
        .setName('Invites')
        .setDesc('Accounts are invite-only. An invite works once and for 7 days.')
        .addButton((b) => b.setButtonText('Create invite').onClick(() => void this.plugin.createInvite()));
    }
  }
}

/** After this long in the background, the live WebSocket is dropped and opened afresh. */
const WAKE_RECONNECT_MS = 30_000;

/** What the service answers when a note can't be live; anything else is "out of reach, try again". */
const REFUSALS = new Set([
  'unauthenticated',
  'forbidden',
  'too_many_documents',
  'too_many_connections',
  'too_large',
  'rate_limited',
]);

/**
 * The name and colour others see at one's cursor: one colour per person, the
 * same on every device. Hex, since y-codemirror.next appends an alpha to it
 * for the selection.
 */
function liveUser(name: string, colorKey = name): { name: string; color: string; colorLight: string } {
  let hash = 0;
  for (const c of colorKey) hash = (hash * 31 + c.charCodeAt(0)) | 0;
  const color = hslToHex(Math.abs(hash) % 360, 0.7, 0.45);
  return { name, color, colorLight: `${color}33` };
}

function hslToHex(h: number, s: number, l: number): string {
  const f = (n: number) => {
    const k = (n + h / 30) % 12;
    const v = l - s * Math.min(l, 1 - l) * Math.max(-1, Math.min(k - 3, 9 - k, 1));
    return Math.round(v * 255)
      .toString(16)
      .padStart(2, '0');
  };
  return `#${f(0)}${f(8)}${f(4)}`;
}

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
