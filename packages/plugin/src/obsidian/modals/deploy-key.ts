import { type App, Setting } from 'obsidian';
import { t } from '../../i18n/index.ts';
import { FormModal } from './form.ts';

/** Shows the deploy key and waits until the owner has added it. */
export class DeployKeyModal extends FormModal<true> {
  private readonly publicKey: string;

  constructor(app: App, publicKey: string) {
    super(app);
    this.publicKey = publicKey;
  }

  override onOpen(): void {
    this.titleEl.setText(t('deployKey.title'));
    this.contentEl.createEl('p', {
      text: t('deployKey.text'),
    });
    const pre = this.contentEl.createEl('pre');
    pre.setText(this.publicKey);
    pre.style.whiteSpace = 'pre-wrap';
    pre.style.wordBreak = 'break-all';
    new Setting(this.contentEl)
      .addButton((b) => b.setButtonText(t('button.copy')).onClick(() => navigator.clipboard.writeText(this.publicKey)))
      .addButton((b) =>
        b
          .setButtonText(t('deployKey.added'))
          .setCta()
          .onClick(() => this.finish(true)),
      );
  }
}
