import { type App, Setting } from 'obsidian';
import { t } from '../../i18n/index.ts';
import type { IncomingShare } from '../../shares.ts';
import { FormModal, stacked } from './form.ts';

/** Folders shared with the user that this vault does not have: add one, under a name of their own. */
export class AcceptSharesModal extends FormModal<{ share: IncomingShare; name: string }> {
  private readonly offered: IncomingShare[];

  constructor(app: App, offered: IncomingShare[]) {
    super(app);
    this.offered = offered;
  }

  override onOpen(): void {
    this.titleEl.setText(t('accept.title'));
    if (this.offered.length === 0) {
      this.contentEl.setText(t('accept.nothing'));
      return;
    }
    for (const share of this.offered) {
      let name = share.folder_name;
      stacked(new Setting(this.contentEl))
        .setName(t('accept.from', { folder: share.folder_name, owner: share.shared_by }))
        .setDesc(t(share.mode === 'ro' ? 'accept.folderNameReadOnly' : 'accept.folderName'))
        .addText((field) => field.setValue(name).onChange((v) => (name = v.trim())))
        .addButton((b) =>
          b
            .setButtonText(t('accept.add'))
            .setCta()
            .onClick(() => this.finish({ share, name })),
        );
    }
  }
}
