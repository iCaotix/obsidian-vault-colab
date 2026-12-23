import { isInFolder, type OwnedShareInfo, type ShareMode } from '@vault-collab/shared';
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

// docs/design/accounts.md, Sharing a folder.

export class ShareCommands {
  private readonly core: Core;
  private readonly syncNow: () => Promise<void>;

  constructor(core: Core, syncNow: () => Promise<void>) {
    this.core = core;
    this.syncNow = syncNow;
  }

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

  async shareFolder(path: string): Promise<void> {
    if (!this.core.requireVault() || !(await this.core.requireMe())) return;
    const root = shareableRoot(this.core.currentVault(), path);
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

  /** From the last /me answer. */
  incoming(): IncomingShare[] {
    return incomingShares(this.core.me, this.core.currentVault());
  }

  /** One of the folders that this vault does not have, or only this one. */
  async acceptShares(only?: IncomingShare): Promise<void> {
    if (!this.core.requireVault() || !(await this.core.requireMe())) return;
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

  /** Returns false after an error. */
  setMode(share: OwnedShareInfo, mode: ShareMode): Promise<boolean> {
    return this.change(
      () => this.core.api.setShareMode(share.id, mode),
      t(mode === 'ro' ? 'share.nowReadOnly' : 'share.canEditAgain'),
    );
  }

  /** Returns false if the user cancels it, or after an error. */
  async stop(shares: OwnedShareInfo[]): Promise<boolean> {
    const people = shares.map((s) => s.recipient).join(', ');
    const text = t('share.stopConfirm', { path: sharedPath(shares[0]!), recipient: people });
    if (!(await confirm(this.core.app, text, t('shares.stop'), { destructive: true }))) return false;
    return this.change(async () => {
      for (const share of shares) await this.core.api.deleteShare(share.id);
    }, t('share.stopped'));
  }

  /** This removes the folder from all the vaults of the recipient. */
  async leave(share: IncomingShare): Promise<void> {
    // The next sync removes the folder.
    if ((await this.leaveOnly(share)) && share.folder !== null) await this.syncNow();
  }

  /** Returns false if the user cancels it, or after an error. */
  private async leaveOnly(share: IncomingShare): Promise<boolean> {
    const text = t('share.leaveConfirm', { folder: share.folder ?? share.folder_name, owner: share.shared_by });
    if (!(await confirm(this.core.app, text, t('shares.leave'), { destructive: true }))) return false;
    return this.change(async () => {
      if (share.remote) await this.core.api.leaveOffer(share.id);
      else await this.core.api.deleteShare(share.id);
    }, t('share.left'));
  }

  /**
   * For the deletions that would make a shared folder empty: the owner stops
   * the share, and the recipient leaves it. Each asks first.
   */
  endShare(folder: string): { label: string; run: () => Promise<boolean> } | null {
    const sharing = folderSharing(this.core.currentVault(), this.core.me?.shares_owned ?? [], folder);
    if (sharing.kind === 'byYou') return { label: t('deletions.stop'), run: () => this.stop(sharing.shares) };
    if (sharing.kind !== 'withYou') return null;
    const { mount } = sharing;
    const share = this.incoming().find((s) => (s.remote ? mount.offer_id : mount.share_id) === s.id);
    return share ? { label: t('deletions.leave'), run: () => this.leaveOnly(share) } : null;
  }

  /** Always ask /me again after the action, because some shares can be changed before an error occurs. */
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

  /** docs/design/sync.md, Rules for edge cases, the rename rows. */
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
