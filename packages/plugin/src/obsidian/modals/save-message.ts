import { Setting } from 'obsidian';
import { t } from '../../i18n/index.ts';
import { button, FormModal, stacked } from './form.ts';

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

export class SaveMessageModal extends FormModal<{ message: string }> {
  override onOpen(): void {
    this.titleEl.setText(t('command.save'));
    let message = '';
    messageField(this.contentEl, (v) => {
      message = v;
    });
    new Setting(this.contentEl)
      .addButton(button(t('button.notNow'), () => this.finish(null)))
      .addButton(button(t('command.save'), () => this.finish({ message }), 'main'));
  }
}
