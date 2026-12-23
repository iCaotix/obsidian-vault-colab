import {
  type MeResponse,
  newSnapshotKey,
  type OwnSnapshotInfo,
  type SnapshotInfo,
  type SnapshotShare,
  sealSnapshot,
  snapshotLink,
} from '@vault-collab/shared';
import { type Menu, Notice, type TAbstractFile, TFile, TFolder } from 'obsidian';
import { ApiError } from '../api-error.ts';
import { sizeText, t } from '../i18n/index.ts';
import { plainHttpWarning } from '../plain-http.ts';
import { shareableRoot } from '../shares.ts';
import { localWebPages, movedWebPages, webPageTitle } from '../web-page.ts';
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
  /** With automatic sync, before an update. Thus the page does not get an old version of the notes. */
  private readonly bringUpToDate: () => Promise<void>;
  private sending = false;

  constructor(core: Core, bringUpToDate: () => Promise<void>) {
    this.core = core;
    this.bringUpToDate = bringUpToDate;
    core.onMe(() => void this.sendToService());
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
    if (!me) return;
    const problem = this.problem(target, me);
    if (problem) {
      new Notice(problem);
      return;
    }
    const kind = { update: false, plainHttp: plainHttpWarning(this.core.settings.serviceUrl) !== null };
    const share: SnapshotShare = {
      key: newSnapshotKey(),
      title: webPageTitle(target.path),
      path: target.path,
      vault_id: this.core.settings.vaultId,
    };
    new WebPageModal(this.core.app, share.title, kind, (days, dialog) =>
      this.make(target, share.key, dialog, me, (sealed, progress) =>
        this.core.api.uploadSnapshot(sealed, days, share, progress),
      ),
    ).open();
  }

  /** The same note or folder as it is now, behind the same link. Each device with the vault can do this. */
  async update(page: OwnSnapshotInfo): Promise<void> {
    if (!this.core.requireVault()) return;
    new WebPageModal(this.core.app, page.share?.title ?? '', { update: true, plainHttp: false }, async (_, dialog) => {
      dialog.status(t('sync.running'));
      await this.bringUpToDate();
      const found = await this.findForUpdate(page.id);
      if (typeof found === 'string') {
        dialog.fail(found);
        return;
      }
      const { target, key, info, me } = found;
      await this.make(target, key, dialog, me, async (sealed, progress) => {
        await this.core.api.updateSnapshot(info.id, sealed, progress);
        return info;
      });
    }).open();
  }

  /** The text tells why an update is not possible. */
  async findForUpdate(
    id: string,
  ): Promise<string | { target: TFile | TFolder; key: string; info: SnapshotInfo; me: MeResponse }> {
    const me = await this.core.refreshMe();
    if (!me) return this.core.settings.token ? this.core.unreachableText : t('need.login');
    const info = me.snapshots.find((p) => p.id === id);
    if (!info?.share?.path) return t('webPage.gone');
    const { path, key } = info.share;
    const target = this.core.app.vault.getAbstractFileByPath(path);
    if (!target || !shareable(target)) return t('webPage.sourceGone', { path });
    return this.problem(target, me) ?? { target, key, info, me };
  }

  private problem(target: TFile | TFolder, me: MeResponse): string | null {
    if (me.limits.snapshot_quota_bytes === 0) return t('webPage.off');
    if (!shareableRoot(this.core.currentVault(), target.path)) return t('webPage.onlyOwn');
    return notesIn(target).length === 0 ? t('webPage.noNotes', { name: webPageTitle(target.path) }) : null;
  }

  /** Renders, encrypts and uploads. */
  private async make(
    target: TFile | TFolder,
    key: string,
    dialog: WebPageDialog,
    me: MeResponse,
    upload: (sealed: Uint8Array, progress: (sent: number) => void) => Promise<SnapshotInfo>,
  ): Promise<void> {
    const max = me.limits.max_snapshot_bytes;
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
      const info = await upload(sealed, (sent) =>
        dialog.status(t('webPage.uploading', { percent: Math.floor((sent * 100) / sealed.byteLength) })),
      );
      await this.core.refreshMe();
      dialog.done(this.linkTo(info.id, key), info.expires_at, page.missing.length);
    } catch (e) {
      dialog.fail(t('webPage.failed', { error: message(e) }));
    }
  }

  private linkTo(id: string, key: string): string {
    return snapshotLink(this.core.settings.serviceUrl, id, key);
  }

  /** Null if the service has no key for the page. */
  link({ id, share }: OwnSnapshotInfo): string | null {
    return share && this.linkTo(id, share.key);
  }

  pages(): OwnSnapshotInfo[] {
    return this.core.me?.snapshots ?? [];
  }

  canUpdate({ share }: OwnSnapshotInfo): boolean {
    return Boolean(share?.path) && share?.vault_id === this.core.settings.vaultId;
  }

  /** Returns false if the user cancels it, or after an error. */
  async delete({ id, share }: OwnSnapshotInfo): Promise<boolean> {
    const text = share ? t('webPage.deleteConfirm', { title: share.title }) : t('webPage.deleteConfirmOther');
    if (!(await confirm(this.core.app, text, t('webPages.delete'), { destructive: true }))) return false;
    try {
      await this.core.api.deleteSnapshot(id);
    } catch (e) {
      // It was deleted already, for example on a different device.
      if (!(e instanceof ApiError && e.status === 404)) {
        new Notice(t('webPage.deleteFailed', { error: message(e) }));
        return false;
      }
    }
    new Notice(t('webPage.deleted'));
    await this.core.refreshMe();
    return true;
  }

  /** The other devices find the note at its new path. Without a connection, the rename waits for the next /me answer. */
  async renamed(file: TAbstractFile, oldPath: string): Promise<void> {
    if (this.core.inState(file.path) || this.core.inState(oldPath)) return;
    const { settings, me } = this.core;
    const hasPage =
      me === null ||
      me.snapshots.some((p) => p.share?.path === oldPath) ||
      settings.webPageRenames.some(([, to]) => to === oldPath);
    if (!settings.token || !hasPage) return;
    settings.webPageRenames.push([oldPath, file.path]);
    await this.core.saveSettings();
    if (me) await this.core.refreshMe();
  }

  /** After each /me answer: the renames, and the keys that are only on this device. */
  private async sendToService(): Promise<void> {
    if (this.sending) return;
    this.sending = true;
    let changed = false;
    try {
      changed = (await this.sendKeys()) || changed;
      changed = (await this.sendRenames()) || changed;
    } catch {
      // There is no connection. The next /me answer starts this again.
    } finally {
      this.sending = false;
    }
    if (changed) await this.core.refreshMe();
  }

  private async sendKeys(): Promise<boolean> {
    const { serviceUrl: service, username, webPages } = this.core.settings;
    const { send, forget } = localWebPages(this.pages(), webPages, { service, username });
    const sent: string[] = [];
    for (const id of send) {
      const { key, title } = webPages[id]!;
      // The path of these pages is not known. This is the only copy of the key. Thus
      // it stays here until the service has it, also after a 404.
      if (await this.setShare(id, { key, title, path: null, vault_id: null })) sent.push(id);
    }
    if (sent.length + forget.length === 0) return false;
    for (const id of [...sent, ...forget]) delete webPages[id];
    await this.core.saveSettings();
    return sent.length > 0;
  }

  private async sendRenames(): Promise<boolean> {
    const { settings } = this.core;
    const renames = settings.webPageRenames.slice();
    if (renames.length === 0) return false;
    const moved = movedWebPages(this.pages(), renames, settings.vaultId);
    for (const { id, share } of moved) await this.setShare(id, share);
    // A rename during the requests is after these.
    settings.webPageRenames = settings.webPageRenames.slice(renames.length);
    await this.core.saveSettings();
    return moved.length > 0;
  }

  /** Returns false if the service does not find the page, for example because a different device deleted it. */
  private async setShare(id: string, share: SnapshotShare): Promise<boolean> {
    try {
      await this.core.api.setSnapshotShare(id, share);
      return true;
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) return false;
      throw e;
    }
  }
}
