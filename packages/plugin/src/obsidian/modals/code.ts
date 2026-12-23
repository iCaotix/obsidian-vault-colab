import type { InviteResponse } from '@vault-collab/shared';
import { type App, Setting } from 'obsidian';
import { t } from '../../i18n/index.ts';
import { button, copyButton, FormModal } from './form.ts';

interface Code {
  title: string;
  text: string;
  code: string;
  done: string;
}

/** Shows a code that the user copies. */
class CodeModal extends FormModal<true> {
  private readonly shown: Code;

  constructor(app: App, shown: Code) {
    super(app);
    this.shown = shown;
  }

  override onOpen(): void {
    const { title, text, code, done } = this.shown;
    this.titleEl.setText(title);
    this.contentEl.createEl('p', { text });
    this.contentEl.createEl('pre', { text: code, cls: 'vault-collab-code' });
    new Setting(this.contentEl)
      .addButton((b) => copyButton(b, t('button.copy'), () => code))
      .addButton(button(done, () => this.finish(true), 'main'));
  }
}

/** Waits until the owner tells that they added the key. */
export const deployKeyDialog = (app: App, code: string) =>
  new CodeModal(app, { title: t('deployKey.title'), text: t('deployKey.text'), code, done: t('deployKey.added') });

/** The service keeps only the hash of the code. Thus it can show the code only one time. */
export const inviteDialog = (app: App, { token, expires_at }: InviteResponse) =>
  new CodeModal(app, {
    title: t('invite.title'),
    text: t('invite.validUntil', { time: new Date(expires_at).toLocaleString() }),
    code: token,
    done: t('button.done'),
  });
