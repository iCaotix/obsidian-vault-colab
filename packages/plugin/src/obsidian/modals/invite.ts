import { type App, Setting } from 'obsidian';
import { t } from '../../i18n/index.ts';
import { FormModal } from './form.ts';

/** Shows a new invite code once; the service keeps only its hash. */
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
    const pre = this.contentEl.createEl('pre');
    pre.setText(this.token);
    pre.style.userSelect = 'text';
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
