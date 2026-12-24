import type { DeletedFile, FileVersionInfo, MountInfo, RestoreResponse } from '@vault-collab/shared';
import { type Menu, Notice, type TAbstractFile, TFile } from 'obsidian';
import { t, tn } from '../i18n/index.ts';
import { keptText, preview } from '../review.ts';
import { rootMount } from '../shares.ts';
import { type Core, message } from './core.ts';
import { confirm } from './modals/confirm.ts';
import { DeletedFilesModal, FileHistoryModal, UndoSaveModal } from './modals/history.ts';
import type { Syncing } from './syncing.ts';

// The file history, restore and undo (docs/design/history.md). Only for the
// vault's own repo, because a recipient has no access to the history.

export class History {
  private readonly core: Core;
  private readonly syncing: Syncing;

  constructor(core: Core, syncing: Syncing) {
    this.core = core;
    this.syncing = syncing;
  }

  /** The open file, if it has a history. */
  activeFile(): TFile | null {
    const file = this.core.app.workspace.getActiveFile();
    return file && this.has(file) ? file : null;
  }

  private has(file: TAbstractFile): boolean {
    if (!this.core.settings.token || !(file instanceof TFile)) return false;
    const root = rootMount(this.core.currentVault());
    return root !== undefined && this.core.mountOf(file.path)?.id === root.id;
  }

  fileMenu(menu: Menu, file: TAbstractFile): void {
    if (!this.has(file)) return;
    menu.addItem((item) =>
      item
        .setTitle(t('command.fileHistory'))
        .setIcon('history')
        .onClick(() => void this.fileHistory(file.path)),
    );
  }

  async fileHistory(path: string): Promise<void> {
    await this.run(async ({ id }) => {
      const { api, app } = this.core;
      const file = path.normalize('NFC');
      const history = await api.fileHistory(id, file);
      const { current } = history;
      const show = (v: FileVersionInfo) =>
        preview(
          {
            path: file,
            old_sha: v.sha,
            old_size: v.size,
            new_sha: current?.sha ?? null,
            new_size: current?.size ?? null,
          },
          (_, side) => (side === 'old' ? api.oldFile(id, v.commit, v.path) : api.blob(id, current!.sha)),
        );
      const version = await new FileHistoryModal(app, file, history, show).ask();
      if (!version) return null;
      // All the versions of the history are in Git. Only an unsaved version is not.
      const unsaved = current !== null && !history.versions.some((v) => v.sha === current.sha);
      if (
        unsaved &&
        !(await confirm(app, t('history.unsavedLost', { file }), t('history.restore'), { destructive: true }))
      )
        return null;
      return api.restore(id, [{ path: file, commit: version.commit, from_path: version.path }]);
    });
  }

  async deletedFiles(): Promise<void> {
    await this.run(async ({ id }) => {
      const { api, app } = this.core;
      const show = (f: DeletedFile) =>
        preview({ path: f.path, old_sha: f.sha, old_size: f.size, new_sha: null, new_size: null }, () =>
          api.oldFile(id, f.commit, f.path),
        );
      const files = await new DeletedFilesModal(app, await api.deletedFiles(id), show).ask();
      return (
        files &&
        api.restore(
          id,
          files.map(({ path, commit }) => ({ path, commit })),
        )
      );
    });
  }

  async undoSave(): Promise<void> {
    await this.run(async ({ id }) => {
      const { api, app } = this.core;
      const commit = await new UndoSaveModal(app, (await api.savedCommits(id)).commits).ask();
      if (!commit) return null;
      const text = t('undo.confirm', { message: commit.message, files: tn('files', commit.file_count) });
      return (await confirm(app, text, t('undo.button'))) ? api.undo(id, commit.commit) : null;
    });
  }

  /**
   * Syncs before and after `action`. Thus the changes of this device are in the
   * working copy, and the device gets the restored files immediately.
   */
  private async run(action: (root: MountInfo) => Promise<RestoreResponse | null>): Promise<void> {
    const { core, syncing } = this;
    if (!core.requireVault()) return;
    if ((await syncing.sync(true)) === null) {
      new Notice(t('history.syncFailed'), 10_000);
      return;
    }
    const root = rootMount(core.currentVault());
    if (!root) {
      new Notice(t('repo.none'));
      return;
    }
    try {
      const result = await action(root);
      if (!result) return;
      await syncing.sync(true);
      await syncing.refreshUnsaved();
      const kept = keptText(result.kept);
      new Notice([tn('history.restored', result.changed), kept].filter(Boolean).join('\n'), kept ? 15_000 : undefined);
    } catch (e) {
      new Notice(t('history.failed', { error: message(e) }), 10_000);
    }
  }
}
