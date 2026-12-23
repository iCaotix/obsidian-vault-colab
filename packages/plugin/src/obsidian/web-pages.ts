import { type MeResponse, newSnapshotKey, type SnapshotInfo, sealSnapshot, snapshotLink } from '@vault-collab/shared';
import { type Menu, Notice, type TAbstractFile, TFile, TFolder } from 'obsidian';
import { ApiError } from '../api-error.ts';
import { sizeText, t } from '../i18n/index.ts';
import { plainHttpWarning } from '../plain-http.ts';
import { shareableRoot } from '../shares.ts';
import { moveWebPages, staleWebPages, type WebPageRow, webPageRows } from '../web-page.ts';
import { type Core, message } from './core.ts';
import { confirm } from './modals/confirm.ts';
import { type WebPageDialog, WebPageModal } from './modals/web-page.ts';
import { notesIn, PageRenderer, type RenderedPage } from './render.ts';

// docs/design/web-pages.md: share a note or a folder as a web page, and the
// list of web pages in the settings.

export const WEB_PAGE_ICON = 'globe';

const shareable = (file: TAbstractFile): file is TFile | TFolder =>
  (file instanceof TFile && file.extension === 'md') || (file instanceof TFolder && !file.isRoot());

const nameOf = (target: TFile | TFolder) => (target instanceof TFile ? target.basename : target.name);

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
    const me = await this.core.requireMe();
    if (!me || !this.canShare(target, me)) return;
    const max = me.limits.max_snapshot_bytes;
    const kind = { update: false, plainHttp: plainHttpWarning(this.core.settings.serviceUrl) !== null };
    new WebPageModal(this.core.app, nameOf(target), kind, (days, dialog) =>
      this.make(target, newSnapshotKey(), dialog, max, async (page, key, sealed, progress) => {
        const info = await this.core.api.uploadSnapshot(sealed, days, progress);
        this.core.settings.webPages[info.id] = {
          key,
          service: this.core.settings.serviceUrl,
          username: this.core.settings.username,
          title: page.title,
          created_at: info.created_at,
          path: target.path,
        };
        return info;
      }),
    ).open();
  }

  /** The same note or folder as it is now, behind the same link. Only the device that has the key can do this. */
  async update(id: string): Promise<void> {
    if (!this.core.requireVault()) return;
    const me = await this.core.requireMe();
    if (!me) return;
    const entry = this.core.settings.webPages[id];
    const info = me.snapshots.find((p) => p.id === id);
    if (!info || !entry?.path) {
      new Notice(t('webPage.gone'));
      return;
    }
    const target = this.core.app.vault.getAbstractFileByPath(entry.path);
    if (!target || !shareable(target)) {
      new Notice(t('webPage.sourceGone', { path: entry.path }));
      return;
    }
    if (!this.canShare(target, me)) return;
    const max = me.limits.max_snapshot_bytes;
    new WebPageModal(this.core.app, nameOf(target), { update: true, plainHttp: false }, (_, dialog) =>
      this.make(target, entry.key, dialog, max, async (page, _key, sealed, progress) => {
        await this.core.api.updateSnapshot(id, sealed, progress);
        entry.title = page.title;
        return info;
      }),
    ).open();
  }

  /** If the result is false, a notice tells why. */
  private canShare(target: TFile | TFolder, me: MeResponse): boolean {
    const problem =
      me.limits.snapshot_quota_bytes === 0
        ? t('webPage.off')
        : !shareableRoot(this.core.currentVault(), target.path)
          ? t('webPage.onlyOwn')
          : notesIn(target).length === 0
            ? t('webPage.noNotes', { name: nameOf(target) })
            : null;
    if (problem) new Notice(problem);
    return problem === null;
  }

  /** Renders, encrypts and uploads. The key stays on this device and in the link. */
  private async make(
    target: TFile | TFolder,
    key: string,
    dialog: WebPageDialog,
    max: number,
    upload: (
      page: RenderedPage,
      key: string,
      sealed: Uint8Array,
      progress: (sent: number) => void,
    ) => Promise<SnapshotInfo>,
  ): Promise<void> {
    try {
      const page = await new PageRenderer(this.core.app).render(target, (done, total) =>
        dialog.status(t('webPage.rendering', { done: Math.min(done + 1, total), total })),
      );
      if (page.outside.length > 0 && !(await dialog.confirmOutside(page.outside))) return;
      if (dialog.closed) return;
      const sealed = await sealSnapshot(page.html, key);
      if (sealed.byteLength > max) {
        dialog.fail(t('webPage.tooLarge', { size: sizeText(sealed.byteLength), max: sizeText(max) }));
        return;
      }
      const info = await upload(page, key, sealed, (sent) =>
        dialog.status(t('webPage.uploading', { percent: Math.floor((sent * 100) / sealed.byteLength) })),
      );
      await this.core.saveSettings();
      await this.core.refreshMe();
      dialog.done(this.link(info.id)!, info.expires_at, page.missing.length);
    } catch (e) {
      dialog.fail(t('webPage.failed', { error: message(e) }));
    }
  }

  /** Thus an update finds a note that got a new name or a new folder. */
  async renamed(file: TAbstractFile, oldPath: string): Promise<void> {
    if (this.core.inState(file.path) || this.core.inState(oldPath)) return;
    if (moveWebPages(this.core.settings.webPages, oldPath, file.path)) await this.core.saveSettings();
  }

  /** Null if a different device made the page. */
  link(id: string): string | null {
    const entry = this.core.settings.webPages[id];
    return entry ? snapshotLink(entry.service, id, entry.key) : null;
  }

  rows(): WebPageRow[] {
    return webPageRows(this.core.me?.snapshots ?? [], this.core.settings.webPages);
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
