import { type App, Modal, type Setting } from 'obsidian';

/** Scopes the rules of styles.css for rows of settings: on a dialog's element, and on the settings tab's. */
export const SCOPE = 'vault-colab';

/** A row whose controls need the dialog's width: they go below its text, whatever the size of the window. */
export function stacked(row: Setting): Setting {
  row.settingEl.addClass('vault-colab-stacked');
  return row;
}

/** A small form: one Setting per field, a submit button, and a promise for the values. */
export abstract class FormModal<T> extends Modal {
  private resolve: (value: T | null) => void = () => {};
  private done = false;

  constructor(app: App) {
    super(app);
    this.modalEl.addClass(SCOPE);
  }

  ask(): Promise<T | null> {
    return new Promise((resolve) => {
      this.resolve = resolve;
      this.open();
    });
  }

  protected finish(value: T | null): void {
    this.done = true;
    this.resolve(value);
    this.close();
  }

  override onClose(): void {
    if (!this.done) this.resolve(null);
    this.contentEl.empty();
  }
}
