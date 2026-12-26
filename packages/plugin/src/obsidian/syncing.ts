import { LIMITS, type MeResponse, syncLimits } from '@vault-collab/shared';
import { type App, Notice, Platform } from 'obsidian';
import { historyAlerts, sizeAlerts } from '../alerts.ts';
import { t } from '../i18n/index.ts';
import { sharedFolders } from '../shares.ts';
import { transferText } from '../status.ts';
import { mountContexts, renamesToKeep } from '../sync/contexts.ts';
import type { SyncEngine } from '../sync/engine.ts';
import type { MountResult, Transfer } from '../sync/types.ts';
import { brokenSharesText, deviceLimits, pausedText, syncReport } from '../sync-report.ts';
import type { AdapterState } from './adapters.ts';
import { type Core, message } from './core.ts';
import type { Deletions } from './deletions.ts';
import { confirm } from './modals/confirm.ts';
import { keepTabs } from './open-tabs.ts';
import type { StatusBar } from './status-bar.ts';

// The sync of the vault (docs/design/sync.md, Sync algorithm), with only one
// sync at a time. The engine, which does not use Obsidian, is in
// sync/engine.ts.

export interface SyncingParts {
  engine: SyncEngine;
  state: AdapterState;
  status: StatusBar;
  /** The changes of a live note go to the other devices through the service. */
  isLive(path: string): boolean;
  /** The sync reads the files. This waits for the text of the renamed notes. */
  written(): Promise<void>;
  /** A different device changed the working copy of a mount. */
  remoteMoved(): void;
  deletions: Deletions;
}

export class Syncing {
  private readonly core: Core;
  private readonly parts: SyncingParts;
  private current: Promise<string[] | null> | null = null;
  /** The last sync had an error, for all the mounts or for one of them. */
  failed = false;
  /** The offer to reload Obsidian is open, and the user did not answer. */
  private reloadOffered = false;
  /** Each notice of automatic sync shows only one time. */
  private readonly shownQuietly = new Set<string>();
  /** On a phone or tablet, during the transfer of a large file. */
  private transferNotice: Notice | null = null;

  constructor(core: Core, parts: SyncingParts) {
    this.core = core;
    this.parts = parts;
  }

  async syncNow(): Promise<void> {
    if (!this.core.requireVault()) return;
    await this.sync(false);
  }

  /**
   * Waits for a sync that runs. `quiet` is for automatic sync, which shows a
   * notice only for new messages. Returns the vault paths that it wrote, or null
   * after an error.
   */
  async sync(quiet: boolean): Promise<string[] | null> {
    while (this.current) await this.current.catch(() => null);
    this.current = this.run(quiet);
    try {
      return await this.current;
    } finally {
      this.current = null;
    }
  }

  private notify(quiet: boolean, text: string, duration?: number, always = false): void {
    if (quiet && !always) {
      if (this.shownQuietly.has(text)) return;
      this.shownQuietly.add(text);
    } else {
      this.shownQuietly.clear();
    }
    new Notice(text, duration);
  }

  private async run(quiet: boolean): Promise<string[] | null> {
    const { core } = this;
    const { settings } = core;
    const { status } = this.parts;
    if (!settings.token || settings.vaultId === null) return null;
    status.render(t('sync.running'));
    let ok = false;
    try {
      const me = await core.refreshMe();
      const vault = me && core.currentVault();
      if (!me || !vault) {
        // There was no answer, or the answer ended the session of this device (refreshMe deleted it).
        const noMe = () => (core.settings.token ? core.unreachableText : t('sync.loggedOut'));
        this.notify(quiet, me ? t('sync.vaultGone') : noMe());
        return null;
      }
      await this.parts.written();
      // Renames that occur during this run are after these.
      const synced = settings.pendingRenames.length;
      const answers = this.parts.deletions.take();
      const contexts = mountContexts(vault, {
        configDir: core.app.vault.configDir,
        pluginDir: core.pluginDir,
        username: me.user.username,
        renames: [...settings.pendingRenames],
        limits: syncLimits(me.limits),
        deviceMaxFileBytes: settings.maxFileMib === null ? null : settings.maxFileMib * 1024 ** 2,
        live: (path) => this.parts.isLive(path),
        ignored: (p) => core.ignored(p),
        liveBase: (p) => settings.liveBases[p] ?? null,
        progress: (transfer) => this.showTransfer(transfer),
        replacing: (path) => keepTabs(core.app, path),
        maxDeletions: settings.maxDeletions,
        approvedDeletion: (p) => answers.approved.has(p),
        restoreDeletion: (p) => answers.restore.has(p),
        ownShares: sharedFolders(vault, me.shares_owned).byYou,
      });

      if (contexts.length > 0) await core.rememberSynced(vault);

      const results: MountResult[] = [];
      const errors: string[] = [];
      const unfinished = new Set<number>();
      for (const ctx of contexts) {
        const label = ctx.folder === '' ? t('sync.vaultLabel') : ctx.folder.slice(0, -1);
        status.render(t('sync.runningMount', { label }));
        try {
          const r = await this.parts.engine.syncMount(ctx);
          const mount = vault.mounts.find((m) => m.id === ctx.id);
          if (r.gone) {
            await core.api.deleteMount(ctx.id);
            this.notify(quiet, t('sync.noLongerShared', { label }));
          }
          if (r.paused) {
            unfinished.add(ctx.id);
            this.notify(quiet, pausedText(label, mount, r.paused), 15_000);
          }
          // The next sync sends a rename again if the device could not read the renamed file.
          if (settings.pendingRenames.some(([, to]) => r.failed.includes(to))) unfinished.add(ctx.id);
          results.push(r);
        } catch (e) {
          unfinished.add(ctx.id);
          errors.push(t('sync.mountError', { label, error: message(e) }));
        }
      }
      settings.pendingRenames = renamesToKeep(settings.pendingRenames, synced, contexts, unfinished);
      // If a mount synced, its base is newer than the bases of the live notes.
      for (const path of Object.keys(settings.liveBases)) {
        const mount = core.mountOf(path);
        const failed = results.some((r) => r.failed.includes(path));
        if (!mount || !(failed || unfinished.has(mount.id))) delete settings.liveBases[path];
      }
      await core.saveSettings();
      await this.parts.deletions.synced(results);
      await this.collectBases(contexts.map((c) => c.id));
      const report = syncReport(results, errors, {
        maxFileBytes: deviceLimits(me.limits, settings.maxFileMib).maxFileBytes,
        serviceMaxFileBytes: syncLimits(me.limits).maxFileBytes,
        quiet,
      });
      for (const note of report) this.notify(quiet, note.text, note.duration, note.always);
      await this.repoAlerts(me);
      const broken = brokenSharesText((await core.refreshMe())?.shares_owned ?? []);
      if (broken) this.notify(quiet, broken, 20_000);
      status.synced(new Date());
      ok = errors.length === 0;
      await this.refreshUnsaved();

      const configDir = `${core.app.vault.configDir}/`;
      if (results.some((r) => r.changedLocally.some((p) => p.startsWith(configDir)))) this.offerReload();
      return results.flatMap((r) => r.changedLocally);
    } catch (e) {
      this.notify(quiet, t('sync.failed', { error: message(e) }), 10_000);
      return null;
    } finally {
      this.failed = !ok;
      this.transferNotice?.hide();
      this.transferNotice = null;
      status.render(ok || !quiet ? undefined : t('sync.failedStatus'));
    }
  }

  /** Where there is no status bar, a notice shows the progress until the sync ends. */
  private showTransfer(transfer: Transfer): void {
    // The transfer of one piece is too short for a notice.
    if (transfer.size <= LIMITS.pieceBytes) return;
    const text = transferText(transfer);
    this.parts.status.render(text);
    if (!Platform.isMobile) return;
    this.transferNotice ??= new Notice('', 0);
    this.transferNotice.setMessage(t('status.text', { text }));
  }

  /**
   * Obsidian reads most settings and plugin code only when it starts. The sync
   * does not wait for the answer, because the question can stay open for hours on
   * a phone.
   */
  private offerReload(): void {
    if (this.reloadOffered) return;
    this.reloadOffered = true;
    void confirm(this.core.app, t('sync.configChanged'), t('sync.reload')).then((reload) => {
      this.reloadOffered = false;
      if (reload) {
        (this.core.app as App & { commands: { executeCommandById(id: string): void } }).commands.executeCommandById(
          'app:reload',
        );
      }
    });
  }

  /** Returns false when there is no connection to the service. */
  async refreshUnsaved(): Promise<boolean> {
    const { settings, services } = this.core;
    if (!settings.token || settings.vaultId === null) return false;
    try {
      this.parts.status.heads(await services.heads(settings.vaultId));
      return true;
    } catch {
      return false;
    }
  }

  /** The changes of this device also come back as events, and have no effect here. */
  async remoteChanged(mounts: { id: number; head: string | null }[]): Promise<void> {
    const vault = this.core.currentVault();
    for (const m of mounts) {
      if (vault && !vault.mounts.some((x) => x.id === m.id)) continue;
      if ((await this.parts.state.load(m.id))?.head !== m.head) {
        this.parts.remoteMoved();
        return;
      }
    }
  }

  /** True if a different device changed the working copy of a mount. */
  async moved(): Promise<boolean> {
    const { settings, services } = this.core;
    if (!settings.token || settings.vaultId === null) return false;
    const mounts = await services.heads(settings.vaultId);
    this.parts.status.heads(mounts);
    for (const m of mounts) {
      const state = await this.parts.state.load(m.id);
      // The head of an empty repo is null, but its first sync is also necessary.
      if (!state || state.head !== m.head) return true;
    }
    return false;
  }

  private async collectBases(mountIds: number[]): Promise<void> {
    const keep = new Set<string>();
    for (const id of mountIds) {
      const st = await this.parts.state.load(id);
      for (const entry of Object.values(st?.files ?? {})) keep.add(entry.sha);
    }
    await this.parts.state.gcBase(keep);
  }

  private async repoAlerts(me: MeResponse): Promise<void> {
    const { settings } = this.core;
    const size = sizeAlerts(me.repos, settings.sizeWarned);
    const history = historyAlerts(me.repos, settings.historyWarned);
    for (const a of size) {
      new Notice(a.text, 15_000);
      settings.sizeWarned[a.repoId] = a.level;
    }
    for (const a of history) {
      new Notice(a.text, 0);
      settings.historyWarned[a.repoId] = a.note;
    }
    if (size.length + history.length > 0) await this.core.saveSettings();
  }
}
