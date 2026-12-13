import { type App, Modal, type Setting } from 'obsidian';

/** The scope of the rules in styles.css, for dialogs and for the settings tab. */
export const SCOPE = 'vault-colab';

/** A row with controls below its text, for all sizes of the window. */
export function stacked(row: Setting): Setting {
  row.settingEl.addClass('vault-colab-stacked');
  return row;
}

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
