import { ignoreProblems } from '@vault-collab/shared';
import { type App, Setting } from 'obsidian';
import { t } from '../../i18n/index.ts';
import { button, FormModal, stacked } from './form.ts';

/**
 * The patterns of the .gitignore of a repo, for its ignore list. The user can
 * change them. The answer is the text for the list, and it is empty if the user
 * syncs all the files.
 */
export class GitignoreModal extends FormModal<string> {
  private readonly text: string;
  private readonly refused: readonly string[];

  constructor(app: App, text: string, refused: readonly string[]) {
    super(app);
    this.text = text;
    this.refused = refused;
  }

  override onOpen(): void {
    let { text } = this;
    this.titleEl.setText(t('gitignore.title'));
    this.contentEl.createEl('p', { text: t('gitignore.intro') });
    if (this.refused.length > 0) {
      this.contentEl.createEl('p', { text: t('gitignore.refused') });
      this.contentEl.createEl('pre', { text: this.refused.join('\n'), cls: 'vault-collab-code' });
    }
    const row = stacked(new Setting(this.contentEl))
      .setName(t('repoDialog.ignore'))
      .setDesc(t('gitignore.listDesc'))
      .addTextArea((field) => {
        field.inputEl.rows = 8;
        field.setValue(text).onChange((v) => {
          text = v;
          row.setErrorMessage(ignoreProblems(v).join('\n'));
        });
      });
    new Setting(this.contentEl).addButton(button(t('gitignore.syncAll'), () => this.finish(''))).addButton(
      button(
        t('gitignore.use'),
        () => {
          if (ignoreProblems(text).length === 0) this.finish(text);
        },
        'main',
      ),
    );
  }
}
