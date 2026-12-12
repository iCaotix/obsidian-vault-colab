import { Setting } from 'obsidian';
import { t } from '../../i18n/index.ts';
import { FormModal, stacked } from './form.ts';

/** A field for a save's commit message, given in the box below the files. */
export function messageField(el: HTMLElement, onChange: (message: string) => void): void {
  stacked(new Setting(el))
    .setName(t('message.name'))
    .setDesc(t('message.desc'))
    .addTextArea((field) => {
      field.setPlaceholder(t('message.placeholder'));
      field.inputEl.rows = 3;
      field.onChange(onChange);
    });
}

/** Asks for a save's commit message, when the setting says to (TODO: Settings, "A message for Save"). */
export class SaveMessageModal extends FormModal<{ message: string }> {
  override onOpen(): void {
    this.titleEl.setText(t('command.save'));
    let message = '';
    messageField(this.contentEl, (v) => {
      message = v;
    });
    new Setting(this.contentEl)
      .addButton((b) => b.setButtonText(t('button.notNow')).onClick(() => this.finish(null)))
      .addButton((b) =>
        b
          .setButtonText(t('command.save'))
          .setCta()
          .onClick(() => this.finish({ message })),
      );
  }
}
