import { type App, type ButtonComponent, Modal, Notice, type Setting } from 'obsidian';
import { t } from '../../i18n/index.ts';

/** The scope of the rules in styles.css, for dialogs and for the settings tab. */
export const SCOPE = 'vault-colab';

const COPIED_MS = 2000;

/** A button that copies the text to the clipboard. For a short time after the click, it shows that the copy is done. */
export function copyButton(b: ButtonComponent, label: string, text: () => string): ButtonComponent {
  let timer: number | undefined;
  return b.setButtonText(label).onClick(async () => {
    try {
      await navigator.clipboard.writeText(text());
    } catch (e) {
      new Notice(t('copy.failed', { error: e instanceof Error ? e.message : String(e) }));
      return;
    }
    b.setButtonText(t('button.copied'));
    window.clearTimeout(timer);
    timer = window.setTimeout(() => b.setButtonText(label), COPIED_MS);
  });
}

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
