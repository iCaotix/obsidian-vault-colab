import { LIMITS, type MeResponse, syncLimits } from '@vault-colab/shared';
import { type App, Notice, Platform } from 'obsidian';
import { historyAlerts, sizeAlerts } from '../alerts.ts';
import { t } from '../i18n/index.ts';
import { transferText } from '../status.ts';
import { mountContexts, renamesToKeep } from '../sync/contexts.ts';
import type { SyncEngine } from '../sync/engine.ts';
import { brokenSharesText, deviceLimits, noPushText, pausedText, syncReport } from '../sync/report.ts';
import type { MountResult, Transfer } from '../sync/types.ts';
import type { AdapterState } from './adapters.ts';
import { type Core, message } from './core.ts';
import { confirm } from './modals/confirm.ts';
import { keepTabs } from './open-tabs.ts';
import type { StatusBar } from './status-bar.ts';

// The sync of the vault (design doc: Sync algorithm). It syncs all the mounts,
// one after the other, with only one sync at a time, and tells the user the
// result. This file also has the checks that automatic sync does between syncs.
// The engine, which does not use Obsidian, is in sync/engine.ts.

export interface SyncingParts {
  engine: SyncEngine;
  state: AdapterState;
  status: StatusBar;
  /** True if a vault path is open and live. Its changes go to the other devices through the service. */
  isLive(path: string): boolean;
  /** A different device changed the working copy of a mount. Automatic sync gets the change. */
  remoteMoved(): void;
}

export class Syncing {
  private readonly core: Core;
  private readonly parts: SyncingParts;
  private current: Promise<string[] | null> | null = null;
  /** The offer to reload Obsidian is open, and the user did not answer. */
  private reloadOffered = false;
  /** The notices that quiet syncs showed before. Thus each notice shows only one time. */
  private readonly shownQuietly = new Set<string>();
  /** On a phone or tablet, during the transfer of a large file. */
  private transferNotice: Notice | null = null;

  constructor(core: Core, parts: SyncingParts) {
    this.core = core;
    this.parts = parts;
  }

  /** Sync now, as the command does it: with a notice about the result. */
  async syncNow(): Promise<void> {
    if (!this.core.requireVault()) return;
    await this.sync(false);
  }

  /**
   * One sync of all the mounts, after a sync that runs now. `quiet` is for
   * automatic sync, which shows a notice only for new messages. Returns the
   * vault paths that it wrote, or null after an error.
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

  private notify(quiet: boolean, text: string, duration?: number): void {
    if (quiet) {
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
      // The session is older than the version of the plugin that asks for this value.
      if (me) settings.service ??= await core.api.service();
      const vault = me && core.currentVault();
      if (!me || !vault) {
        // There was no answer, or the answer ended the session of this device (refreshMe deleted it).
        const why = me ? 'sync.vaultGone' : core.settings.token ? 'sync.unreachable' : 'sync.loggedOut';
        this.notify(quiet, t(why));
        return null;
      }
      // If renames occur during this run, they are added after these.
      const synced = settings.pendingRenames.length;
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
          if (r.noPush > 0) {
            unfinished.add(ctx.id);
            this.notify(quiet, noPushText(label, mount, r.noPush, me.repos), 20_000);
          }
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
        if (!mount || !unfinished.has(mount.id)) delete settings.liveBases[path];
      }
      await core.saveSettings();
      await this.collectBases(contexts.map((c) => c.id));
      const report = syncReport(results, errors, {
        maxFileBytes: deviceLimits(me.limits, settings.maxFileMib).maxFileBytes,
        serviceMaxFileBytes: syncLimits(me.limits).maxFileBytes,
        quiet,
      });
      for (const note of report) this.notify(quiet, note.text, note.duration);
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
      this.transferNotice?.hide();
      this.transferNotice = null;
      status.render(ok || !quiet ? undefined : t('sync.failedStatus'));
    }
  }

  /**
   * Shows the progress of a large file in the status bar. Where there is no
   * status bar, it shows a notice until the sync ends.
   */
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
   * Obsidian reads most settings and plugin code only when it starts. Thus
   * offer to reload it. The sync does not wait for the answer and continues,
   * because the question can stay open for hours on a phone. While the question
   * is open, a later sync does not ask again.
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

  /**
   * Gets the number of unsaved files of the vault, for the status bar. Returns
   * false when there is no connection to the service.
   */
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

  /**
   * An event: the working copies of these mounts changed. Sync if one of the
   * mounts is in this vault and changed after the last sync of this device. The
   * changes of this device also come back as events, and have no effect here.
   */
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

  /** The check of automatic sync: did a different device change the working copy of a mount? */
  async moved(): Promise<boolean> {
    const { settings, services } = this.core;
    if (!settings.token || settings.vaultId === null) return false;
    const mounts = await services.heads(settings.vaultId);
    this.parts.status.heads(mounts);
    for (const m of mounts) {
      const state = await this.parts.state.load(m.id);
      // This device never synced the mount, or the mount changed after the last
      // sync. The head of an empty repo is null, but its first sync is also
      // necessary.
      if (!state || state.head !== m.head) return true;
    }
    return false;
  }

  /** Keep the base content only for files that a mount still uses. */
  private async collectBases(mountIds: number[]): Promise<void> {
    const keep = new Set<string>();
    for (const id of mountIds) {
      const st = await this.parts.state.load(id);
      for (const entry of Object.values(st?.files ?? {})) keep.add(entry.sha);
    }
    await this.parts.state.gcBase(keep);
  }

  /**
   * Alerts that each device shows one time: the size of a repo passed the next
   * size step, or its history was rewritten.
   */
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
