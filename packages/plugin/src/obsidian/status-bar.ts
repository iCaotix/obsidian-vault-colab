import { Menu, Notice } from 'obsidian';
import { t } from '../i18n/index.ts';
import { activePause, type Pause, statusText, unsavedTotal } from '../status.ts';
import type { Core } from './core.ts';

// The status bar (TODO: Settings, "Pause automatic sync"): when the vault
// last synced, how many files are unsaved, and a menu with the unsaved
// changes, syncing, saving and the pause of automatic sync, which lives here.

export interface StatusActions {
  showUnsaved(): void;
  syncNow(): void;
  saveNow(): void;
  /** Automatic sync, to run at once after a pause ends. */
  syncSoon(): void;
}

export class StatusBar {
  private readonly core: Core;
  private readonly el: HTMLElement;
  private readonly actions: StatusActions;
  private lastSync: Date | null = null;
  /** Files synced but not saved, in every mount of the vault, as of the last check. */
  private unsaved = 0;
  private resumeTimer: number | null = null;

  constructor(core: Core, el: HTMLElement, actions: StatusActions) {
    this.core = core;
    this.el = el;
    this.actions = actions;
    // A click shows what the next Save commits, among other things.
    el.addClass('mod-clickable');
    el.setAttr('aria-label', 'Vault Colab');
    core.onForget(() => this.render());
    this.render();
    this.resumeLater();
  }

  /** The line for the state as it is, or `text` while something runs, such as a sync. */
  render(text?: string): void {
    if (text) {
      this.el.setText(t('status.text', { text }));
      return;
    }
    this.el.setText(
      statusText({
        loggedIn: this.core.settings.token !== null,
        lastSync: this.lastSync,
        unsaved: this.unsaved,
        pause: this.paused(),
      }),
    );
  }

  /** A sync of the whole vault ended. */
  synced(at: Date): void {
    this.lastSync = at;
  }

  /** Every mount's working copy as the service reported it: their unsaved files. */
  heads(mounts: readonly { unsaved: number }[]): void {
    this.unsaved = unsavedTotal(mounts);
    this.render();
  }

  /** The pause of automatic sync, while it lasts. */
  paused(): Pause | null {
    return activePause(this.core.settings.autoSyncPause);
  }

  async pause(ms: number | null): Promise<void> {
    this.core.settings.autoSyncPause = { until: ms === null ? null : Date.now() + ms };
    await this.core.saveSettings();
    this.resumeLater();
    this.render();
    new Notice(ms === null ? t('pause.untilResumed') : t('pause.hour'));
  }

  async resume(): Promise<void> {
    const was = this.paused();
    this.core.settings.autoSyncPause = null;
    await this.core.saveSettings();
    this.resumeLater();
    this.render();
    if (was) new Notice(t('pause.resumed'));
    this.actions.syncSoon();
  }

  /** When a pause for a time ends, sync at once rather than at the next timer. */
  private resumeLater(): void {
    this.stop();
    const until = this.core.settings.autoSyncPause?.until;
    if (until == null) return;
    this.resumeTimer = window.setTimeout(
      () => {
        this.resumeTimer = null;
        this.core.settings.autoSyncPause = null;
        void this.core.saveSettings();
        this.render();
        this.actions.syncSoon();
      },
      Math.max(0, until - Date.now()),
    );
  }

  /** For unloading: the timer that ends a pause goes. */
  stop(): void {
    if (this.resumeTimer !== null) window.clearTimeout(this.resumeTimer);
    this.resumeTimer = null;
  }

  /** The menu a click opens: the unsaved changes, syncing and saving, and the pause. */
  menu(e: MouseEvent): void {
    const menu = new Menu();
    menu.addItem((i) => i.setTitle(t('command.showUnsaved')).onClick(() => this.actions.showUnsaved()));
    menu.addItem((i) => i.setTitle(t('command.syncNow')).onClick(() => this.actions.syncNow()));
    menu.addItem((i) => i.setTitle(t('command.save')).onClick(() => this.actions.saveNow()));
    if (this.core.settings.autoSync) {
      menu.addSeparator();
      if (this.paused()) menu.addItem((i) => i.setTitle(t('command.resume')).onClick(() => void this.resume()));
      else {
        menu.addItem((i) => i.setTitle(t('command.pauseHour')).onClick(() => void this.pause(60 * 60_000)));
        menu.addItem((i) => i.setTitle(t('command.pause')).onClick(() => void this.pause(null)));
      }
    }
    menu.showAtMouseEvent(e);
  }
}
