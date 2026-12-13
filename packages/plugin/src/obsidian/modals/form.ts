import { type App, Modal, type Setting } from 'obsidian';

/**
 * The scope of the rules in styles.css for rows of settings. It is on the
 * element of a dialog and on that of the settings tab.
 */
export const SCOPE = 'vault-colab';

/**
 * A row with controls that must have the full width of the dialog. They go
 * below its text, for all sizes of the window.
 */
export function stacked(row: Setting): Setting {
  row.settingEl.addClass('vault-colab-stacked');
  return row;
}

/** A small form: one Setting for each field, a submit button, and a promise for the values. */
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
