import type { OfferedShareInfo } from '@vault-colab/shared';
import { type App, Setting } from 'obsidian';
import { t } from '../../i18n/index.ts';
import { FormModal } from './form.ts';

/** A share offered to this user; `remote` for one from a user of a peer service, whose id is the offer's. */
export type OfferedItem = Pick<OfferedShareInfo, 'id' | 'shared_by' | 'folder_name' | 'mode' | 'state'> & {
  remote?: boolean;
};

export class AcceptSharesModal extends FormModal<{ shareId: number; name: string; remote: boolean }> {
  private readonly offered: OfferedItem[];

  constructor(app: App, offered: OfferedItem[]) {
    super(app);
    this.offered = offered;
  }

  override onOpen(): void {
    this.titleEl.setText(t('accept.title'));
    if (this.offered.length === 0) {
      this.contentEl.setText(t('accept.nothing'));
      return;
    }
    for (const s of this.offered) {
      let name = s.folder_name;
      new Setting(this.contentEl)
        .setName(t('accept.from', { folder: s.folder_name, owner: s.shared_by }))
        .setDesc(t(s.mode === 'ro' ? 'accept.folderNameReadOnly' : 'accept.folderName'))
        .addText((field) => field.setValue(name).onChange((v) => (name = v.trim())))
        .addButton((b) =>
          b
            .setButtonText(t('accept.add'))
            .setCta()
            .onClick(() => this.finish({ shareId: s.id, name, remote: s.remote === true })),
        );
    }
  }
}
