import { SETUP_ACTION } from '@vault-collab/shared';
import { Notice, Platform, Plugin, parseYaml, TFile, TFolder } from 'obsidian';
import { ApiClient } from './api.ts';
import { isConflictCopy } from './conflicts.ts';
import { t } from './i18n/index.ts';
import { AccountCommands } from './obsidian/account.ts';
import { AdapterFiles, AdapterState, obsidianTransport } from './obsidian/adapters.ts';
import { CONFLICT_VIEW, ConflictView, showConflicts } from './obsidian/conflict-view.ts';
import { Core } from './obsidian/core.ts';
import { Deletions } from './obsidian/deletions.ts';
import { EventSockets } from './obsidian/events.ts';
import { FolderMarks } from './obsidian/folder-marks.ts';
import { LiveNotes } from './obsidian/live.ts';
import { adoptOldPlugin, oldPluginEnabled } from './obsidian/old-name.ts';
import { RepoCommands } from './obsidian/repo.ts';
import { Saving } from './obsidian/saving.ts';
import { openSettings, VaultCollabSettingTab } from './obsidian/settings-tab.ts';
import { ShareCommands } from './obsidian/sharing.ts';
import { StatusBar } from './obsidian/status-bar.ts';
import { Syncing } from './obsidian/syncing.ts';
import { WebPageCommands } from './obsidian/web-pages.ts';
import { Services } from './services.ts';
import { defaultSettings, loadSettings, type Settings, storeSettings } from './settings.ts';
import { AutoSync } from './sync/auto.ts';
import { SyncEngine } from './sync/engine.ts';

/** After this time in the background, the sockets can be lost and give no signal. */
const WAKE_RECONNECT_MS = 30_000;

export default class VaultCollabPlugin extends Plugin {
  private auto!: AutoSync;
  private events!: EventSockets;
  private live!: LiveNotes;
  private status!: StatusBar;

  private get pluginDir(): string {
    return this.manifest.dir ?? `${this.app.vault.configDir}/plugins/${this.manifest.id}`;
  }

  override async onload(): Promise<void> {
    const secrets = this.app.secretStorage;
    const adapter = this.app.vault.adapter;
    const { configDir } = this.app.vault;
    if (await oldPluginEnabled(adapter, configDir)) {
      new Notice(t('oldPlugin.enabled'), 0);
      return;
    }
    await adoptOldPlugin(adapter, configDir, this.pluginDir, secrets);
    const settings = loadSettings((await this.loadData()) as Partial<Settings> | null, Platform.isMobile, secrets);
    const files = new AdapterFiles(adapter);
    const state = new AdapterState(adapter, this.pluginDir, () => new Notice(t('state.damaged'), 0));
    // The vault synced, but data.json does not contain its identity.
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

    const statusEl = this.addStatusBarItem();
    this.status = new StatusBar(core, statusEl, {
      showUnsaved: () => void saving.showUnsaved(),
      reviewDeletions: () => void deletions.ask(),
      syncNow: () => void syncing.syncNow(),
      saveNow: () => void saving.saveNow(),
      syncSoon: () => this.auto.now(),
    });
    this.registerDomEvent(statusEl, 'click', (e) => this.status.menu(e));
    this.register(() => this.status.stop());

    this.live = new LiveNotes(core, state, this.addStatusBarItem());
    this.registerEditorExtension(this.live.editorExtension());
    this.registerEvent(this.app.workspace.on('active-leaf-change', () => this.live.render()));

    const deletions = new Deletions(core, {
      syncNow: () => syncing.syncNow(),
      endShare: (folder) => shares.endShare(folder),
      changed: () => this.status.render(),
    });
    const syncing = new Syncing(core, {
      deletions,
      engine,
      state,
      status: this.status,
      isLive: (path) => this.live.find(path) !== null,
      remoteMoved: () => this.auto.remoteChanged(),
    });
    const saving = new Saving(core, syncing);

    // docs/design/working-copy.md.
    this.auto = new AutoSync({
      enabled: () =>
        settings.autoSync &&
        !this.status.paused() &&
        settings.heldDeletions === null &&
        settings.token !== null &&
        settings.vaultId !== null &&
        // A desktop window behind a different app has the state hidden, but it
        // must continue to sync. The app on a phone in the background must not.
        (!Platform.isMobile || document.visibilityState === 'visible'),
      sync: () => syncing.sync(true),
      failed: () => syncing.failed,
      moved: () => syncing.moved(),
    });
    this.auto.setChangeDelay(settings.sendDelaySeconds * 1000);
    const changed = (path: string) => {
      // A live note goes to the other devices through the service. The files of the plugin never sync.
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

    // docs/design/working-copy.md, Events. While there is no connection, the
    // timers tell the device when to sync.
    this.events = new EventSockets(core, {
      changed: (mounts) => void syncing.remoteChanged(mounts),
      connected: (allUp) => this.auto.eventsConnected(allUp),
    });
    this.app.workspace.onLayoutReady(() => {
      this.auto.start();
      this.auto.now();
      this.events.start();
    });

    // A phone stops the app in the background, and also its sockets.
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
    const webPages = new WebPageCommands(core);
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
    this.addCommand({
      id: 'review-deletions',
      name: t('command.reviewDeletions'),
      checkCallback: (checking) => {
        if (settings.heldDeletions === null) return false;
        if (!checking) void deletions.ask();
        return true;
      },
    });
    this.addCommand({ id: 'log-in', name: t('command.logIn'), callback: () => void account.logIn() });
    // obsidian://vault-collab-setup?service=…&code=…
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
    this.addCommand({
      id: 'share-web-page',
      name: t('command.shareWebPage'),
      checkCallback: (checking) => {
        const note = webPages.activeNote();
        if (note && !checking) void webPages.share(note);
        return note !== null;
      },
    });

    this.registerEvent(
      this.app.workspace.on('file-menu', (menu, file) => {
        if (file instanceof TFolder && !file.isRoot()) shares.folderMenu(menu, file.path);
        webPages.fileMenu(menu, file);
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
      new VaultCollabSettingTab(this, core, {
        account,
        repos,
        shares,
        webPages,
        setSendDelay: (seconds) => this.auto.setChangeDelay(seconds * 1000),
        defaultDeviceName: defaultSettings(Platform.isMobile).deviceName,
      }),
    );

    if (settings.token) this.app.workspace.onLayoutReady(() => void core.refreshMe());
  }

  override onunload(): void {
    // These are missing if onload stopped early.
    this.auto?.stop();
    this.events?.stop();
    this.live?.close();
  }
}
