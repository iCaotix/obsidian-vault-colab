import { type App, Setting } from 'obsidian';
import { t, tn } from '../../i18n/index.ts';
import { FormModal } from './form.ts';

/** The list shows this number of paths, and then only the number of the others. */
const SHOWN = 100;

export type HeldAnswer = 'delete' | 'restore' | 'end-share';

/**
 * The deletions that the sync did not send (docs/design/sync.md, Deletions).
 * With `emptied`, the deletions make that shared folder empty. Then there is no
 * Delete all, but the user can end the share.
 */
export class HeldDeletionsModal extends FormModal<HeldAnswer> {
  private readonly paths: readonly string[];
  private readonly emptied: { folder: string; endLabel: string | null } | null;

  constructor(app: App, paths: readonly string[], emptied: { folder: string; endLabel: string | null } | null) {
    super(app);
    this.paths = paths;
    this.emptied = emptied;
  }

  override onOpen(): void {
    const { emptied } = this;
    this.titleEl.setText(emptied ? t('deletions.emptyTitle') : t('deletions.title'));
    this.contentEl.createEl('p', {
      text: emptied ? t('deletions.emptyIntro', { folder: emptied.folder }) : tn('deletions.intro', this.paths.length),
    });
    const list = this.contentEl.createEl('ul', { cls: 'vault-collab-held-list' });
    for (const path of [...this.paths].sort().slice(0, SHOWN)) list.createEl('li', { text: path });
    if (this.paths.length > SHOWN) list.createEl('li', { text: t('deletions.more', { n: this.paths.length - SHOWN }) });

    const buttons = new Setting(this.contentEl);
    if (!emptied) {
      buttons.addButton((b) =>
        b
          .setButtonText(t('deletions.deleteAll'))
          .setDestructive()
          .onClick(() => this.finish('delete')),
      );
    } else if (emptied.endLabel) {
      buttons.addButton((b) =>
        b
          .setButtonText(emptied.endLabel!)
          .setDestructive()
          .onClick(() => this.finish('end-share')),
      );
    }
    buttons.addButton((b) => {
      b.setButtonText(t('deletions.restoreAll'))
        .setCta()
        .onClick(() => this.finish('restore'));
      // Enter must not delete.
      window.setTimeout(() => b.buttonEl.focus(), 0);
    });
  }
}
