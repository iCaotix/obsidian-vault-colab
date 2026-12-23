import type { VaultInfo } from '@vault-collab/shared';
import { type App, Setting } from 'obsidian';
import { t, tn } from '../../i18n/index.ts';
import { button, FormModal } from './form.ts';

export class VaultPickerModal extends FormModal<{ id: number } | { create: string }> {
  private readonly vaults: VaultInfo[];
  private readonly suggestedName: string;

  constructor(app: App, vaults: VaultInfo[], suggestedName: string) {
    super(app);
    this.vaults = vaults;
    this.suggestedName = suggestedName;
  }

  override onOpen(): void {
    this.titleEl.setText(t('picker.title'));
    for (const v of this.vaults) {
      new Setting(this.contentEl)
        .setName(v.name)
        .setDesc(tn('picker.mounts', v.mounts.length))
        .addButton(button(t('button.use'), () => this.finish({ id: v.id })));
    }
    let name = this.suggestedName;
    new Setting(this.contentEl)
      .setName(t('picker.newVault'))
      .addText((field) => field.setValue(name).onChange((v) => (name = v.trim())))
      .addButton(button(t('button.create'), () => this.finish({ create: name }), 'main'));
  }
}
