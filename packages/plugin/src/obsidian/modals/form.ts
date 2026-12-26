import { type App, type ButtonComponent, Modal, Notice, Platform, type Setting } from 'obsidian';
import { t } from '../../i18n/index.ts';

/** The scope of the rules in styles.css, for dialogs and for the settings tab. */
export const SCOPE = 'vault-collab';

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

/** For `addButton`. `main` is the button that Enter clicks, and `delete` has the warning style. */
export const button = (label: string, run: () => unknown, style?: 'main' | 'delete') => (b: ButtonComponent) => {
  b.setButtonText(label).onClick(() => void run());
  if (style === 'main') b.setCta();
  if (style === 'delete') b.setDestructive();
};

/** A row with controls below its text, for all sizes of the window. */
export function stacked(row: Setting): Setting {
  row.settingEl.addClass('vault-collab-stacked');
  return row;
}

/**
 * Enter in a field of one line clicks a button: the button of the same row if
 * the row has one, and it does not delete. If not, the only main button of the
 * dialog. A suggestion list that is open has its own scope, and gets the Enter.
 */
export function enterSubmits(modal: Modal): void {
  modal.scope.register([], 'Enter', (evt) => {
    // instanceOf also operates for a dialog in a different window.
    const field = evt.target as Node | null;
    if (evt.isComposing || !field?.instanceOf(HTMLInputElement) || !TEXT_TYPES.has(field.type)) return true;
    const visible = (b: HTMLButtonElement) => !b.disabled && b.offsetParent !== null;
    const row = [...(field.closest('.setting-item')?.querySelectorAll('button') ?? [])].filter(visible);
    const main = [...modal.contentEl.querySelectorAll<HTMLButtonElement>('button.mod-cta')].filter(visible);
    const button =
      row.length === 1 && !row[0]!.hasClass('mod-warning') ? row[0] : main.length === 1 ? main[0] : undefined;
    if (!button) return true;
    button.click();
    return false;
  });
}

/**
 * On a phone, the keyboard makes the dialog lower (styles.css). The browser does
 * not scroll then, and the field with the focus can be outside the visible part.
 * Call this after open(), because the dialog can move to a different window.
 */
export function keepFieldVisible(modal: Modal): void {
  if (!Platform.isPhone) return;
  const { win } = modal.contentEl;
  new (win as Window & typeof globalThis).ResizeObserver(() => {
    const field = modal.contentEl.doc.activeElement;
    if (field?.matches('input, textarea') && modal.contentEl.contains(field))
      field.scrollIntoView({ block: 'nearest' });
  }).observe(modal.contentEl);
}

const TEXT_TYPES = new Set(['text', 'password', 'number', 'url', 'email', 'search']);

export abstract class FormModal<T> extends Modal {
  private resolve: (value: T | null) => void = () => {};
  private done = false;

  constructor(app: App) {
    super(app);
    this.modalEl.addClass(SCOPE);
    enterSubmits(this);
  }

  ask(): Promise<T | null> {
    return new Promise((resolve) => {
      this.resolve = resolve;
      this.open();
    });
  }

  override open(): void {
    super.open();
    keepFieldVisible(this);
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
