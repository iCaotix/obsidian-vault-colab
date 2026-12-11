import type { PeerUsersResponse, ShareMode } from '@vault-colab/shared';
import { type App, Setting } from 'obsidian';
import { t } from '../../i18n/index.ts';
import { FormModal } from './form.ts';

export class ShareModal extends FormModal<{ recipient: string; mode: ShareMode }> {
  private readonly folder: string;
  private readonly suggestions: PeerUsersResponse['users'];

  /** `suggestions`: users of peer services, offered as the recipient is typed. */
  constructor(app: App, folder: string, suggestions: PeerUsersResponse['users'] = []) {
    super(app);
    this.folder = folder;
    this.suggestions = suggestions;
  }

  override onOpen(): void {
    this.titleEl.setText(t('shareDialog.title', { folder: this.folder }));
    let recipient = '';
    let mode: ShareMode = 'rw';
    new Setting(this.contentEl)
      .setName(t('shareDialog.recipient'))
      .setDesc(this.suggestions.length > 0 ? t('shareDialog.recipientFederated') : t('shareDialog.recipientLocal'))
      .addText((field) => {
        field.onChange((v) => {
          recipient = v.trim();
        });
        if (this.suggestions.length > 0) {
          const id = 'vault-colab-share-recipients';
          const list = this.contentEl.createEl('datalist', { attr: { id } });
          for (const u of this.suggestions)
            list.createEl('option', { attr: { value: u.address, label: u.author_name } });
          field.inputEl.setAttr('list', id);
        }
      });
    new Setting(this.contentEl).setName(t('shareDialog.access')).addDropdown((d) =>
      d
        .addOption('rw', t('access.canEdit'))
        .addOption('ro', t('access.readOnly'))
        .setValue(mode)
        .onChange((v) => {
          mode = v as ShareMode;
        }),
    );
    new Setting(this.contentEl).addButton((b) =>
      b
        .setButtonText(t('shareDialog.share'))
        .setCta()
        .onClick(() => this.finish({ recipient, mode })),
    );
  }
}
