import { type App, Setting } from 'obsidian';
import { t } from '../../i18n/index.ts';
import { FormModal } from './form.ts';

/** The service keeps only the hash of the code. Thus it can show the code only one time. */
export class InviteModal extends FormModal<true> {
  private readonly token: string;
  private readonly expires: string;

  constructor(app: App, token: string, expires: string) {
    super(app);
    this.token = token;
    this.expires = expires;
  }

  override onOpen(): void {
    this.titleEl.setText(t('invite.title'));
    this.contentEl.createEl('p', {
      text: t('invite.validUntil', { time: new Date(this.expires).toLocaleString() }),
    });
    this.contentEl.createEl('pre', { text: this.token, cls: 'vault-colab-code' });
    new Setting(this.contentEl)
      .addButton((b) => b.setButtonText(t('button.copy')).onClick(() => navigator.clipboard.writeText(this.token)))
      .addButton((b) =>
        b
          .setButtonText(t('button.done'))
          .setCta()
          .onClick(() => this.finish(true)),
      );
  }
}
