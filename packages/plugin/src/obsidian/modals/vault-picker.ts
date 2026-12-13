import type { VaultInfo } from '@vault-colab/shared';
import { type App, Setting } from 'obsidian';
import { t, tn } from '../../i18n/index.ts';
import { FormModal } from './form.ts';

/** Asks which of the user's vaults on the service this Obsidian vault is (design doc: Vaults). */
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
        .addButton((b) => b.setButtonText(t('button.use')).onClick(() => this.finish({ id: v.id })));
    }
    let name = this.suggestedName;
    new Setting(this.contentEl)
      .setName(t('picker.newVault'))
      .addText((field) => field.setValue(name).onChange((v) => (name = v.trim())))
      .addButton((b) =>
        b
          .setButtonText(t('button.create'))
          .setCta()
          .onClick(() => this.finish({ create: name })),
      );
  }
}
