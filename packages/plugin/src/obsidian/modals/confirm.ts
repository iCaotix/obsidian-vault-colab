import { type App, Setting } from 'obsidian';
import { t } from '../../i18n/index.ts';
import { FormModal } from './form.ts';

export class ConfirmModal extends FormModal<true> {
  private readonly text: string;
  private readonly action: string;

  constructor(app: App, text: string, action: string) {
    super(app);
    this.text = text;
    this.action = action;
  }

  override onOpen(): void {
    this.contentEl.createEl('p', { text: this.text });
    new Setting(this.contentEl)
      .addButton((b) => b.setButtonText(t('button.notNow')).onClick(() => this.finish(null)))
      .addButton((b) =>
        b
          .setButtonText(this.action)
          .setCta()
          .onClick(() => this.finish(true)),
      );
  }
}
