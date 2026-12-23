import { Menu, Notice } from 'obsidian';
import { t } from '../i18n/index.ts';
import { activePause, type Pause, statusText, unsavedTotal } from '../status.ts';
import type { Core } from './core.ts';

export interface StatusActions {
  showUnsaved(): void;
  reviewDeletions(): void;
  syncNow(): void;
  saveNow(): void;
  syncSoon(): void;
}

export class StatusBar {
  private readonly core: Core;
  private readonly el: HTMLElement;
  private readonly actions: StatusActions;
  private lastSync: Date | null = null;
  /** The files that are synced but not saved, in all the mounts of the vault, at the last check. */
  private unsaved = 0;
  private resumeTimer: number | null = null;

  constructor(core: Core, el: HTMLElement, actions: StatusActions) {
    this.core = core;
    this.el = el;
    this.actions = actions;
    el.addClass('mod-clickable');
    el.setAttr('aria-label', 'Vault Collab');
    core.onForget(() => this.render());
    this.render();
    this.resumeLater();
  }

  /** `text` replaces the line while a task runs, for example a sync. */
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
        held: this.held(),
      }),
    );
  }

  synced(at: Date): void {
    this.lastSync = at;
  }

  heads(mounts: readonly { unsaved: number }[]): void {
    this.unsaved = unsavedTotal(mounts);
    this.render();
  }

  private held(): number {
    const held = this.core.settings.heldDeletions;
    return held ? held.paths.length + held.emptiedShares.reduce((n, s) => n + s.paths.length, 0) : 0;
  }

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

  /** When a timed pause ends, sync immediately and do not wait for the next timer. */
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

  stop(): void {
    if (this.resumeTimer !== null) window.clearTimeout(this.resumeTimer);
    this.resumeTimer = null;
  }

  menu(e: MouseEvent): void {
    const menu = new Menu();
    if (this.held() > 0) {
      menu.addItem((i) => i.setTitle(t('command.reviewDeletions')).onClick(() => this.actions.reviewDeletions()));
      menu.addSeparator();
    }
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
