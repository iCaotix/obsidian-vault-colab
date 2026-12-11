import type { VaultInfo } from '@vault-colab/shared';
import { Notice } from 'obsidian';
import { t, tn } from '../i18n/index.ts';
import { preview, revertAllPlan, revertConfirmText, type UnsavedAction, type UnsavedGroup } from '../review.ts';
import { type Core, message } from './core.ts';
import { confirm } from './modals/confirm.ts';
import { SaveMessageModal } from './modals/save-message.ts';
import { UnsavedModal } from './modals/unsaved.ts';
import type { Syncing } from './syncing.ts';

// Save and what it commits (design doc: Working copy and Save): Save syncs,
// then commits every mount's unsaved changes; the list of unsaved files
// saves a choice of them or reverts them; Revert all takes every one back.

export class Saving {
  private readonly core: Core;
  private readonly syncing: Syncing;

  constructor(core: Core, syncing: Syncing) {
    this.core = core;
    this.syncing = syncing;
  }

  /** Save: sync, then commit every mount's unsaved changes to its repo. */
  async saveNow(): Promise<void> {
    const { core } = this;
    if (!core.requireVault()) return;
    let commitMessage: string | undefined;
    if (core.settings.askSaveMessage) {
      const asked = await new SaveMessageModal(core.app).ask();
      if (!asked) return;
      commitMessage = asked.message;
    }
    if ((await this.syncing.sync(true)) === null) {
      new Notice(t('save.syncFailed'), 10_000);
      return;
    }
    const vault = core.currentVault();
    if (!vault) return;
    let saved = 0;
    const errors: string[] = [];
    try {
      for (const m of await core.services.heads(vault.id)) {
        const mount = vault.mounts.find((x) => x.id === m.id);
        if (m.unsaved === 0 || !mount || mount.mode === 'ro') continue;
        const label = mount.kind === 'root' ? t('sync.vaultLabel') : mount.name!;
        try {
          saved += (await core.services.save(m.id, commitMessage ? { message: commitMessage } : undefined)).saved;
        } catch (e) {
          errors.push(t('sync.mountError', { label, error: message(e) }));
        }
      }
    } catch (e) {
      errors.push(message(e));
    }
    await this.syncing.refreshUnsaved();
    if (errors.length > 0) new Notice(t('save.partial', { errors: errors.join('\n') }), 15_000);
    else new Notice(saved > 0 ? tn('save.done', saved) : t('save.nothing'));
  }

  /**
   * What the next Save commits: every unsaved file of the vault, with its
   * diff, to save a choice of them or put them back as on the branch (TODO:
   * Features). Syncs first, so this device's own changes are in the list.
   */
  async showUnsaved(): Promise<void> {
    if (!this.core.requireVault()) return;
    await this.syncing.sync(true);
    const vault = this.core.currentVault();
    if (!vault) return;
    const groups = await this.unsavedGroups(vault);
    if (!groups) return;
    const action = await new UnsavedModal(this.core.app, groups, (group, file) =>
      preview(file, (sha) => this.core.services.blob(group.mountId, sha)),
    ).ask();
    if (action) await this.act(action, groups);
  }

  /**
   * Put every unsaved file of this vault back to the version last saved, in
   * the folders this user may change, after one confirmation that names them.
   * For a mistake such as a folder emptied on one device, whose deletions
   * synced to everyone: as long as nobody saved, Git still has every file.
   */
  async revertAll(): Promise<void> {
    if (!this.core.requireVault()) return;
    await this.syncing.sync(true);
    const vault = this.core.currentVault();
    if (!vault) return;
    const groups = await this.unsavedGroups(vault);
    if (!groups) return;
    const { paths, failed } = revertAllPlan(groups);
    if (failed.length > 0) new Notice(failed.join('\n'), 15_000);
    if (paths.size === 0) {
      if (failed.length === 0) new Notice(t('unsaved.nothing'));
      return;
    }
    await this.act({ kind: 'revert', paths, message: '' }, groups);
  }

  /** The vault's mounts with unsaved files, and those files; null when the service could not list them. */
  private async unsavedGroups(vault: VaultInfo): Promise<UnsavedGroup[] | null> {
    const groups: UnsavedGroup[] = [];
    try {
      for (const m of await this.core.services.heads(vault.id)) {
        const mount = vault.mounts.find((x) => x.id === m.id);
        if (!mount || m.unsaved === 0) continue;
        const root = mount.kind === 'root';
        const group: UnsavedGroup = {
          mountId: m.id,
          label: root ? t('review.thisVault') : mount.name!,
          folder: root ? '' : `${mount.name}/`,
          readOnly: mount.mode === 'ro',
          files: [],
        };
        try {
          group.files = (await this.core.services.unsaved(m.id)).files;
        } catch (e) {
          group.error = message(e);
        }
        groups.push(group);
      }
    } catch (e) {
      new Notice(t('review.listFailed', { error: message(e) }), 10_000);
      return null;
    }
    return groups;
  }

  /** Save or revert the ticked files, a revert after a confirmation that names them. */
  private async act(action: UnsavedAction, groups: UnsavedGroup[]): Promise<void> {
    const { core } = this;
    if (action.kind === 'revert') {
      const text = revertConfirmText(groups, action.paths, core.settings.username);
      if (!(await confirm(core.app, text, t('review.revert'), { destructive: true }))) return;
    }
    let done = 0;
    const errors: string[] = [];
    for (const [mountId, paths] of action.paths) {
      const label = groups.find((g) => g.mountId === mountId)?.label ?? t('review.aFolder');
      try {
        done +=
          action.kind === 'save'
            ? (await core.services.save(mountId, { paths, ...(action.message ? { message: action.message } : {}) }))
                .saved
            : (await core.services.revert(mountId, { paths })).reverted;
      } catch (e) {
        errors.push(t('sync.mountError', { label, error: message(e) }));
      }
    }
    // This device takes the reverted versions now, not at the next event.
    if (action.kind === 'revert') await this.syncing.sync(true);
    await this.syncing.refreshUnsaved();
    const saving = action.kind === 'save';
    if (errors.length > 0)
      new Notice(t(saving ? 'review.notAllSaved' : 'review.notAllReverted', { errors: errors.join('\n') }), 15_000);
    else new Notice(tn(saving ? 'save.done' : 'review.reverted', done));
  }
}
