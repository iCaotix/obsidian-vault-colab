import { Notice, type TAbstractFile, TFolder } from 'obsidian';
import { ApiError } from '../api.ts';
import { t } from '../i18n/index.ts';
import { renameAction, shareableRoot } from '../shares.ts';
import { recordRename } from '../sync/contexts.ts';
import { type Core, message } from './core.ts';
import { AcceptSharesModal } from './modals/accept-shares.ts';
import { ManageSharesModal } from './modals/manage-shares.ts';
import { ShareModal } from './modals/share.ts';

// Shared folders (design doc: Sharing a folder): sharing one of this vault's
// folders, adding a folder shared with the user, changing and ending shares,
// and what a rename in the vault means for them.

export class ShareCommands {
  private readonly core: Core;
  /** Sync now, once a shared folder was added to the vault. */
  private readonly syncNow: () => Promise<void>;

  constructor(core: Core, syncNow: () => Promise<void>) {
    this.core = core;
    this.syncNow = syncNow;
  }

  async shareFolder(path: string): Promise<void> {
    if (!this.core.requireVault()) return;
    const root = shareableRoot((await this.core.refreshMe()) && this.core.currentVault(), path);
    if (!root) {
      new Notice(t('share.onlyOwn'));
      return;
    }
    // Users of peer services, if any; the dialog works without them.
    const peerUsers = await this.core.api.peerUsers().then(
      (r) => r.users,
      () => [],
    );
    const input = await new ShareModal(this.core.app, path, peerUsers).ask();
    if (!input?.recipient) return;
    try {
      await this.core.api.createShare(root.repo_id!, path, input.recipient, input.mode);
      new Notice(t('share.done', { path, recipient: input.recipient }));
      await this.core.refreshMe();
    } catch (e) {
      const hint = e instanceof ApiError && e.code === 'folder_not_found' ? t('share.syncFirst') : '';
      new Notice(t('share.failed', { error: message(e), hint }), 10_000);
    }
  }

  async acceptShares(): Promise<void> {
    if (!this.core.requireVault()) return;
    const me = await this.core.refreshMe();
    if (!me) return;
    const mounts = this.core.currentVault()?.mounts ?? [];
    const mounted = new Set(mounts.map((m) => m.share_id));
    const mountedOffers = new Set(mounts.map((m) => m.offer_id));
    const choice = await new AcceptSharesModal(this.core.app, [
      ...me.shares_offered.filter((s) => s.state !== 'revoked' && !mounted.has(s.id)),
      // From users of peer services; their ids are the offers', not shares'.
      ...(me.remote_offers ?? []).filter((o) => !mountedOffers.has(o.id)).map((o) => ({ ...o, remote: true })),
    ]).ask();
    if (!choice) return;
    try {
      if (choice.remote) await this.core.api.mountOffer(choice.shareId, this.core.settings.vaultId!, choice.name);
      else await this.core.api.mountShare(choice.shareId, this.core.settings.vaultId!, choice.name);
      await this.core.refreshMe();
      await this.syncNow();
    } catch (e) {
      new Notice(t('share.addFailed', { error: message(e) }), 10_000);
    }
  }

  async manageShares(): Promise<void> {
    const me = await this.core.refreshMe();
    if (!me) {
      new Notice(t('need.login'));
      return;
    }
    const action = await new ManageSharesModal(
      this.core.app,
      me.shares_owned.filter((s) => s.state !== 'revoked'),
      [
        ...me.shares_offered.filter((s) => s.state !== 'revoked'),
        ...(me.remote_offers ?? []).map((o) => ({ ...o, remote: true })),
      ],
    ).ask();
    if (!action) return;
    try {
      if (action.kind === 'mode') {
        await this.core.api.setShareMode(action.shareId, action.mode);
        new Notice(t(action.mode === 'ro' ? 'share.nowReadOnly' : 'share.canEditAgain'));
      } else if (action.kind === 'leave' && action.remote) {
        await this.core.api.leaveOffer(action.shareId);
        new Notice(t('share.left'));
      } else {
        await this.core.api.deleteShare(action.shareId);
        new Notice(action.kind === 'stop' ? t('share.stopped') : t('share.left'));
      }
      await this.core.refreshMe();
    } catch (e) {
      new Notice(t('share.changeFailed', { error: message(e) }));
    }
  }

  /** Design doc: Rules for edge cases, the three rename rows. */
  async renamed(file: TAbstractFile, oldPath: string): Promise<void> {
    const action = renameAction(
      this.core.currentVault(),
      this.core.me?.shares_owned ?? [],
      oldPath,
      file.path,
      file instanceof TFolder,
    );
    switch (action.kind) {
      case 'rename-mount':
        // The new name holds at once, before the service hears of it: until then a
        // note in the folder would belong to no mount, or to the vault's own repo,
        // and an editor that follows the rename would go live in the wrong document.
        this.core.setMountName(action.mountId, file.path);
        try {
          await this.core.api.renameMount(action.mountId, file.path);
          await this.core.refreshMe();
        } catch (e) {
          this.core.setMountName(action.mountId, oldPath);
          new Notice(t('share.renameFailed', { error: message(e) }));
          await this.core.app.fileManager.renameFile(file, oldPath);
        }
        return;
      case 'undo':
        new Notice(t(action.notice));
        await this.core.app.fileManager.renameFile(file, oldPath);
        return;
      case 'record':
        this.core.settings.pendingRenames = recordRename(this.core.settings.pendingRenames, oldPath, file.path);
        await this.core.saveSettings();
        return;
    }
  }
}
