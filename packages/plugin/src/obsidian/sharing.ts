import { isInFolder, type OwnedShareInfo, type ShareMode } from '@vault-colab/shared';
import { type Menu, Notice, type TAbstractFile, TFolder } from 'obsidian';
import { ApiError } from '../api.ts';
import { t } from '../i18n/index.ts';
import {
  folderSharing,
  type IncomingShare,
  incomingShares,
  renameAction,
  shareableRoot,
  sharedPath,
} from '../shares.ts';
import { recordRename } from '../sync/contexts.ts';
import { type Core, message } from './core.ts';
import { SHARED_BY_YOU_ICON, SHARED_WITH_YOU_ICON } from './folder-marks.ts';
import { AcceptSharesModal } from './modals/accept-shares.ts';
import { confirm } from './modals/confirm.ts';
import { ShareModal } from './modals/share.ts';

// Shared folders (design doc: Sharing a folder). This code shares a folder of
// this vault, adds a folder that is shared with the user, and changes or ends
// shares. It also does the necessary steps after a rename in the vault.

export class ShareCommands {
  private readonly core: Core;
  /** Runs Sync now, after a shared folder is added to the vault. */
  private readonly syncNow: () => Promise<void>;

  constructor(core: Core, syncNow: () => Promise<void>) {
    this.core = core;
    this.syncNow = syncNow;
  }

  /** The items in the menu of a folder: share it, manage its shares, or leave a folder that is shared with the user. */
  folderMenu(menu: Menu, path: string): void {
    const sharing = folderSharing(this.core.currentVault(), this.core.me?.shares_owned ?? [], path);
    const add = (title: string, icon: string, action: () => unknown) =>
      menu.addItem((item) =>
        item
          .setTitle(title)
          .setIcon(icon)
          .onClick(() => void action()),
      );
    switch (sharing.kind) {
      case 'none':
        add(t('menu.shareFolder'), SHARED_BY_YOU_ICON, () => this.shareFolder(path));
        return;
      case 'byYou':
        add(t('menu.manageSharing'), SHARED_BY_YOU_ICON, () => this.shareFolder(path));
        add(t('menu.stopSharing'), 'x', () => this.stop(sharing.shares));
        return;
      case 'withYou': {
        const { mount } = sharing;
        const share = this.incoming().find((s) => (s.remote ? mount.offer_id : mount.share_id) === s.id);
        if (share) add(t('menu.leave', { owner: share.shared_by }), SHARED_WITH_YOU_ICON, () => this.leave(share));
        return;
      }
      case 'inside':
        return;
    }
  }

  /** Share a folder of this vault, and change or end its shares. */
  async shareFolder(path: string): Promise<void> {
    if (!this.core.requireVault()) return;
    const root = shareableRoot((await this.core.refreshMe()) && this.core.currentVault(), path);
    if (!root) {
      new Notice(t('share.onlyOwn'));
      return;
    }
    new ShareModal(this.core.app, path, {
      shares: () => {
        const sharing = folderSharing(this.core.currentVault(), this.core.me?.shares_owned ?? [], path);
        return sharing.kind === 'byYou' ? sharing.shares : [];
      },
      people: [
        this.core.api.users().catch(() => []),
        this.core.api.peerUsers().then(
          (r) => r.users,
          () => [],
        ),
      ],
      setMode: (share, mode) => this.setMode(share, mode),
      stop: (shares) => this.stop(shares),
      share: async (recipient, mode) => {
        try {
          await this.core.api.createShare(root.repo_id!, path, recipient, mode);
        } catch (e) {
          return shareProblem(e, recipient);
        }
        new Notice(t('share.done', { path, recipient }));
        await this.core.refreshMe();
        return null;
      },
    }).open();
  }

  /** All the folders that are shared with the user, from the last /me answer. */
  incoming(): IncomingShare[] {
    return incomingShares(this.core.me, this.core.currentVault());
  }

  /**
   * Add a folder that is shared with the user to this vault: one of the folders
   * that it does not have, or only this one.
   */
  async acceptShares(only?: IncomingShare): Promise<void> {
    if (!this.core.requireVault()) return;
    if (!(await this.core.refreshMe())) return;
    const offered = this.incoming().filter(
      (s) => s.folder === null && (!only || (s.id === only.id && s.remote === only.remote)),
    );
    const choice = await new AcceptSharesModal(this.core.app, offered).ask();
    if (!choice) return;
    const { share, name } = choice;
    try {
      if (share.remote) await this.core.api.mountOffer(share.id, this.core.settings.vaultId!, name);
      else await this.core.api.mountShare(share.id, this.core.settings.vaultId!, name);
      await this.core.refreshMe();
      await this.syncNow();
    } catch (e) {
      new Notice(t('share.addFailed', { error: message(e) }), 10_000);
    }
  }

  /** An owner changes the access of a recipient. Returns false after an error. */
  setMode(share: OwnedShareInfo, mode: ShareMode): Promise<boolean> {
    return this.change(
      () => this.core.api.setShareMode(share.id, mode),
      t(mode === 'ro' ? 'share.nowReadOnly' : 'share.canEditAgain'),
    );
  }

  /**
   * An owner stops the share of a folder, with one person or with all its
   * recipients. Returns false if the user cancels it, or after an error.
   */
  async stop(shares: OwnedShareInfo[]): Promise<boolean> {
    const people = shares.map((s) => s.recipient).join(', ');
    const text = t('share.stopConfirm', { path: sharedPath(shares[0]!), recipient: people });
    if (!(await confirm(this.core.app, text, t('shares.stop'), { destructive: true }))) return false;
    return this.change(async () => {
      for (const share of shares) await this.core.api.deleteShare(share.id);
    }, t('share.stopped'));
  }

  /** The recipient leaves a share. This removes the folder from all their vaults. */
  async leave(share: IncomingShare): Promise<void> {
    const text = t('share.leaveConfirm', { folder: share.folder ?? share.folder_name, owner: share.shared_by });
    if (!(await confirm(this.core.app, text, t('shares.leave'), { destructive: true }))) return;
    const left = await this.change(async () => {
      if (share.remote) await this.core.api.leaveOffer(share.id);
      else await this.core.api.deleteShare(share.id);
    }, t('share.left'));
    // The next sync removes the folder.
    if (left && share.folder !== null) await this.syncNow();
  }

  /**
   * Change a share and show a notice. Always ask /me again after that, because
   * some shares can be changed before an error occurs.
   */
  private async change(action: () => Promise<unknown>, done: string): Promise<boolean> {
    let ok = true;
    try {
      await action();
      new Notice(done);
    } catch (e) {
      ok = false;
      new Notice(t('share.changeFailed', { error: message(e) }));
    }
    await this.core.refreshMe();
    return ok;
  }

  /** Design doc: Rules for edge cases, the three rename rows. */
  async renamed(file: TAbstractFile, oldPath: string): Promise<void> {
    // The plugin's own files: a large download that goes to its path, and the
    // old file that it replaces (sync/incoming.ts).
    const state = `${this.core.pluginDir}/state`;
    if (isInFolder(state, file.path) || isInFolder(state, oldPath)) return;
    const action = renameAction(
      this.core.currentVault(),
      this.core.me?.shares_owned ?? [],
      oldPath,
      file.path,
      file instanceof TFolder,
    );
    switch (action.kind) {
      case 'rename-mount':
        // The new name applies immediately, before the service gets it. Without
        // this, a note in the folder belongs to no mount, or to the repo of the
        // vault. An editor that follows the rename then uses an incorrect live
        // document.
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

/** The reason why a folder cannot be shared, for the recipient field of the dialog. */
function shareProblem(e: unknown, recipient: string): string {
  switch (e instanceof ApiError ? e.code : '') {
    case 'user_not_found':
      return t('share.noUser', { recipient });
    case 'already_shared':
      return t('share.already', { recipient });
    case 'folder_not_found':
      return t('share.syncFirst');
    case 'nested_share':
      return t('share.nested');
    default:
      return t('share.failed', { error: message(e) });
  }
}
