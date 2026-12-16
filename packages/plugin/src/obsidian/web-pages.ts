import { newSnapshotKey, type SnapshotInfo, sealSnapshot, snapshotLink } from '@vault-colab/shared';
import { type Menu, Notice, type TAbstractFile, TFile, TFolder } from 'obsidian';
import { ApiError } from '../api.ts';
import { sizeText, t } from '../i18n/index.ts';
import { shareableRoot } from '../shares.ts';
import { staleWebPages, type WebPageRow, webPageRows } from '../web-page.ts';
import { type Core, message } from './core.ts';
import { confirm } from './modals/confirm.ts';
import { type WebPageDialog, WebPageModal } from './modals/web-page.ts';
import { notesIn, PageRenderer } from './render.ts';

// docs/design/web-pages.md: share a note or a folder as a web page, and the
// list of web pages in the settings.

export const WEB_PAGE_ICON = 'globe';

const shareable = (file: TAbstractFile): file is TFile | TFolder =>
  (file instanceof TFile && file.extension === 'md') || (file instanceof TFolder && !file.isRoot());

export class WebPageCommands {
  private readonly core: Core;

  constructor(core: Core) {
    this.core = core;
    core.onMe(() => void this.forgetStale());
  }

  fileMenu(menu: Menu, file: TAbstractFile): void {
    if (!this.core.settings.token || !shareable(file)) return;
    menu.addItem((item) =>
      item
        .setTitle(t('menu.shareWebPage'))
        .setIcon(WEB_PAGE_ICON)
        .onClick(() => void this.share(file)),
    );
  }

  /** For the command. */
  activeNote(): TFile | null {
    const file = this.core.app.workspace.getActiveFile();
    return file && shareable(file) ? (file as TFile) : null;
  }

  async share(target: TFile | TFolder): Promise<void> {
    if (!this.core.requireVault()) return;
    const me = await this.core.refreshMe();
    if (!me) {
      new Notice(t('webPage.failed', { error: t('sync.unreachable') }));
      return;
    }
    const max = me.limits.max_snapshot_bytes;
    if (max === undefined || me.limits.snapshot_quota_bytes === 0) {
      new Notice(t(max === undefined ? 'webPage.notSupported' : 'webPage.off'));
      return;
    }
    if (!shareableRoot(this.core.currentVault(), target.path)) {
      new Notice(t('webPage.onlyOwn'));
      return;
    }
    const name = target instanceof TFile ? target.basename : target.name;
    if (notesIn(target).length === 0) {
      new Notice(t('webPage.noNotes', { name }));
      return;
    }
    new WebPageModal(this.core.app, name, (days, dialog) => this.make(target, days, dialog, max)).open();
  }

  /** Renders, encrypts and uploads. The key stays on this device and in the link. */
  private async make(target: TFile | TFolder, days: number | null, dialog: WebPageDialog, max: number): Promise<void> {
    try {
      const page = await new PageRenderer(this.core.app).render(target, (done, total) =>
        dialog.status(t('webPage.rendering', { done: Math.min(done + 1, total), total })),
      );
      if (page.outside.length > 0 && !(await dialog.confirmOutside(page.outside))) return;
      if (dialog.closed) return;
      const key = newSnapshotKey();
      const sealed = await sealSnapshot(page.html, key);
      if (sealed.byteLength > max) {
        dialog.fail(t('webPage.tooLarge', { size: sizeText(sealed.byteLength), max: sizeText(max) }));
        return;
      }
      const info = await this.core.api.uploadSnapshot(sealed, days, (sent) =>
        dialog.status(t('webPage.uploading', { percent: Math.floor((sent * 100) / sealed.byteLength) })),
      );
      this.core.settings.webPages[info.id] = {
        key,
        service: this.core.settings.serviceUrl,
        username: this.core.settings.username,
        title: page.title,
        created_at: info.created_at,
      };
      await this.core.saveSettings();
      await this.core.refreshMe();
      dialog.done(this.link(info.id)!, info.expires_at, page.missing.length);
    } catch (e) {
      dialog.fail(t('webPage.failed', { error: message(e) }));
    }
  }

  /** Null if a different device made the page. */
  link(id: string): string | null {
    const entry = this.core.settings.webPages[id];
    return entry ? snapshotLink(entry.service, id, entry.key) : null;
  }

  rows(): WebPageRow[] {
    return webPageRows(this.core.me?.snapshots ?? [], this.core.settings.webPages);
  }

  async copyLink(id: string): Promise<void> {
    const link = this.link(id);
    if (!link) return;
    await navigator.clipboard.writeText(link);
    new Notice(t('webPage.copied'));
  }

  /** Returns false if the user cancels it, or after an error. */
  async delete(page: SnapshotInfo): Promise<boolean> {
    const title = this.core.settings.webPages[page.id]?.title;
    const text = title ? t('webPage.deleteConfirm', { title }) : t('webPage.deleteConfirmOther');
    if (!(await confirm(this.core.app, text, t('webPages.delete'), { destructive: true }))) return false;
    try {
      await this.core.api.deleteSnapshot(page.id);
    } catch (e) {
      // It was deleted already, for example on a different device.
      if (!(e instanceof ApiError && e.status === 404)) {
        new Notice(t('webPage.deleteFailed', { error: message(e) }));
        return false;
      }
    }
    delete this.core.settings.webPages[page.id];
    await this.core.saveSettings();
    new Notice(t('webPage.deleted'));
    await this.core.refreshMe();
    return true;
  }

  /** The keys of pages that the service deleted, or whose time ended. */
  private async forgetStale(): Promise<void> {
    const pages = this.core.me?.snapshots;
    if (!pages) return;
    const { serviceUrl: service, username, webPages } = this.core.settings;
    const stale = staleWebPages(pages, webPages, { service, username }, Date.now());
    if (stale.length === 0) return;
    for (const id of stale) delete this.core.settings.webPages[id];
    await this.core.saveSettings();
  }
}
