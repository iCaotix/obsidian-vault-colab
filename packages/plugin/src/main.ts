import { SETUP_ACTION } from '@vault-colab/shared';
import { Platform, Plugin, parseYaml, TFile, TFolder } from 'obsidian';
import { ApiClient } from './api.ts';
import { isConflictCopy } from './conflicts.ts';
import { t } from './i18n/index.ts';
import { AccountCommands } from './obsidian/account.ts';
import { AdapterFiles, AdapterState, obsidianTransport } from './obsidian/adapters.ts';
import { CONFLICT_VIEW, ConflictView, showConflicts } from './obsidian/conflict-view.ts';
import { Core } from './obsidian/core.ts';
import { EventSockets } from './obsidian/events.ts';
import { FolderMarks } from './obsidian/folder-marks.ts';
import { LiveNotes } from './obsidian/live.ts';
import { RepoCommands } from './obsidian/repo.ts';
import { Saving } from './obsidian/saving.ts';
import { openSettings, VaultColabSettingTab } from './obsidian/settings-tab.ts';
import { ShareCommands } from './obsidian/sharing.ts';
import { StatusBar } from './obsidian/status-bar.ts';
import { Syncing } from './obsidian/syncing.ts';
import { Services } from './services.ts';
import { defaultSettings, loadSettings, type Settings, storeSettings } from './settings.ts';
import { AutoSync } from './sync/auto.ts';
import { SyncEngine } from './sync/engine.ts';

// The plugin: it loads the settings, builds its parts (obsidian/) in the
// order they need each other, and registers what Obsidian calls: commands,
// the status bar, the editor extension, vault and workspace events, the
// setup link handler and the settings tab. The parts do the work.

/** After this long in the background, the live and events sockets are dropped and opened afresh. */
const WAKE_RECONNECT_MS = 30_000;

export default class VaultColabPlugin extends Plugin {
  private auto!: AutoSync;
  private events!: EventSockets;
  private live!: LiveNotes;
  private status!: StatusBar;

  private get pluginDir(): string {
    return this.manifest.dir ?? `${this.app.vault.configDir}/plugins/${this.manifest.id}`;
  }

  override async onload(): Promise<void> {
    const secrets = this.app.secretStorage;
    const settings = loadSettings((await this.loadData()) as Partial<Settings> | null, Platform.isMobile, secrets);
    const adapter = this.app.vault.adapter;
    const files = new AdapterFiles(adapter);
    const state = new AdapterState(adapter, this.pluginDir);
    // Synced by a plugin that did not write down which vault it was.
    if (!settings.syncedVault && settings.vaultId !== null && (await state.any())) {
      const { serviceUrl: url, username, vaultId: id } = settings;
      settings.syncedVault = { service: null, url, username, id };
    }
    ApiClient.version = this.manifest.version;
    const api = new ApiClient(settings.serviceUrl, settings.token, obsidianTransport);
    const services = new Services({
      home: api,
      transport: obsidianTransport,
      deviceName: () => settings.deviceName,
      sessions: () => settings.remoteSessions,
      save: () => core.saveSettings(),
      renewed: (service) => this.events.renewed(service),
    });
    const core = new Core({
      app: this.app,
      settings,
      store: (s) => this.saveData(storeSettings(s, secrets)),
      api,
      services,
      pluginDir: this.pluginDir,
    });
    const engine = new SyncEngine(files, services, state, parseYaml);

    // The status bar first, then the live note's status beside it.
    const statusEl = this.addStatusBarItem();
    this.status = new StatusBar(core, statusEl, {
      showUnsaved: () => void saving.showUnsaved(),
      syncNow: () => void syncing.syncNow(),
      saveNow: () => void saving.saveNow(),
      syncSoon: () => this.auto.now(),
    });
    this.registerDomEvent(statusEl, 'click', (e) => this.status.menu(e));
    this.register(() => this.status.stop());

    this.live = new LiveNotes(core, state, this.addStatusBarItem());
    this.registerEditorExtension(this.live.editorExtension());
    this.registerEvent(this.app.workspace.on('active-leaf-change', () => this.live.render()));

    const syncing = new Syncing(core, {
      engine,
      state,
      status: this.status,
      isLive: (path) => this.live.find(path) !== null,
      remoteMoved: () => this.auto.remoteChanged(),
    });
    const saving = new Saving(core, syncing);

    // Design doc: Working copy and Save. The device syncs by itself; Save commits.
    this.auto = new AutoSync({
      enabled: () =>
        settings.autoSync &&
        !this.status.paused() &&
        settings.token !== null &&
        settings.vaultId !== null &&
        // A desktop window behind another app reads as hidden, and keeps syncing; a phone's app in the background does not.
        (!Platform.isMobile || document.visibilityState === 'visible'),
      sync: () => syncing.sync(true),
      moved: () => syncing.moved(),
    });
    this.auto.setChangeDelay(settings.sendDelaySeconds * 1000);
    const changed = (path: string) => {
      // A live note reaches the others through the service; the plugin's own files never sync.
      if (this.live.find(path) || !core.mountOf(path)) return;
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
    this.events = new EventSockets(core, {
      changed: (mounts) => void syncing.remoteChanged(mounts),
      connected: (allUp) => this.auto.eventsConnected(allUp),
    });
    this.app.workspace.onLayoutReady(() => {
      this.auto.start();
      this.auto.now();
      this.events.start();
    });

    // A phone suspends the app in the background, and its sockets with it.
    let hiddenAt = 0;
    this.registerDomEvent(document, 'visibilitychange', () => {
      if (document.visibilityState === 'hidden') hiddenAt = Date.now();
      else {
        const long = hiddenAt > 0 && Date.now() - hiddenAt > WAKE_RECONNECT_MS;
        this.live.wake(long);
        this.events.wake(long);
        this.auto.now();
      }
    });
    this.registerDomEvent(window, 'online', () => {
      this.live.wake(true);
      this.events.wake(true);
      this.auto.now();
    });

    const syncSoon = () => this.auto.now();
    const repos = new RepoCommands(core, syncSoon);
    const account = new AccountCommands(core, {
      status: this.status,
      events: this.events,
      repos,
      syncSoon,
      connect: (url, token) => new ApiClient(url, token, obsidianTransport),
      forgetSynced: () => state.forget(),
    });
    const shares = new ShareCommands(core, () => syncing.syncNow());
    const marks = new FolderMarks(core);
    this.register(() => marks.remove());

    this.registerView(CONFLICT_VIEW, (leaf) => new ConflictView(leaf, core));

    this.addRibbonIcon('save', t('ribbon.save'), () => void saving.saveNow());
    this.addCommand({ id: 'save', name: t('command.save'), callback: () => void saving.saveNow() });
    this.addCommand({ id: 'sync-now', name: t('command.syncNow'), callback: () => void syncing.syncNow() });
    this.addCommand({ id: 'show-unsaved', name: t('command.showUnsaved'), callback: () => void saving.showUnsaved() });
    this.addCommand({ id: 'revert-all', name: t('command.revertAll'), callback: () => void saving.revertAll() });
    this.addCommand({
      id: 'pause-auto-sync-hour',
      name: t('command.pauseHour'),
      callback: () => void this.status.pause(60 * 60_000),
    });
    this.addCommand({ id: 'pause-auto-sync', name: t('command.pause'), callback: () => void this.status.pause(null) });
    this.addCommand({ id: 'resume-auto-sync', name: t('command.resume'), callback: () => void this.status.resume() });
    this.addCommand({ id: 'log-in', name: t('command.logIn'), callback: () => void account.logIn() });
    // A setup link from the admin: obsidian://vault-colab-setup?service=…&code=…
    this.registerObsidianProtocolHandler(
      SETUP_ACTION,
      (params) => void account.setupFromLink(params.service, params.code),
    );
    this.addCommand({ id: 'log-out', name: t('command.logOut'), callback: () => void account.logOut() });
    this.addCommand({
      id: 'accept-shares',
      name: t('command.acceptShares'),
      callback: () => void shares.acceptShares(),
    });
    this.addCommand({
      id: 'show-conflicts',
      name: t('command.showConflicts'),
      callback: () => void showConflicts(this.app),
    });
    this.addCommand({ id: 'connect-repo', name: t('command.connectRepo'), callback: () => void repos.connectRepo() });
    this.addCommand({
      id: 'create-invite',
      name: t('command.createInvite'),
      callback: () => void account.createInvite(),
    });
    this.addCommand({
      id: 'manage-shares',
      name: t('command.manageShares'),
      callback: () => void core.refreshMe().then(() => openSettings(this.app, this.manifest.id)),
    });
    this.addCommand({ id: 'devices', name: t('command.devices'), callback: () => void account.manageSessions() });
    this.addCommand({ id: 'add-device', name: t('command.addDevice'), callback: () => void account.addDevice() });
    this.addCommand({ id: 'manage-repo', name: t('command.manageRepo'), callback: () => void repos.manageRepo() });

    this.registerEvent(
      this.app.workspace.on('file-menu', (menu, file) => {
        if (file instanceof TFolder && !file.isRoot()) shares.folderMenu(menu, file.path);
        if (file instanceof TFile && isConflictCopy(file.path)) {
          menu.addItem((i) =>
            i
              .setTitle(t('menu.resolveConflict'))
              .setIcon('git-compare')
              .onClick(() => void showConflicts(this.app, file.path)),
          );
        }
      }),
    );
    this.registerEvent(
      this.app.vault.on('rename', (file, oldPath) => {
        this.live.renamed(oldPath);
        void shares.renamed(file, oldPath);
      }),
    );
    this.addSettingTab(
      new VaultColabSettingTab(this, core, {
        account,
        repos,
        shares,
        setSendDelay: (seconds) => this.auto.setChangeDelay(seconds * 1000),
        defaultDeviceName: defaultSettings(Platform.isMobile).deviceName,
      }),
    );

    if (settings.token) this.app.workspace.onLayoutReady(() => void core.refreshMe());
  }

  override onunload(): void {
    this.auto.stop();
    this.events.stop();
    this.live.close();
  }
}
