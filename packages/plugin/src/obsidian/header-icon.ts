import type { ItemView } from 'obsidian';

/** An icon in the header of a view, for Obsidian mobile, which has no status bar. */
export class HeaderIcon {
  private readonly tap: (evt: MouseEvent, text: string) => void;
  private shown: { view: ItemView; icon: string; el: HTMLElement; text: string } | null = null;

  constructor(tap: (evt: MouseEvent, text: string) => void) {
    this.tap = tap;
  }

  /** Without a view or an icon, there is no icon. */
  show(view: ItemView | null, icon: string | null, text: string): void {
    if (this.shown && (this.shown.view !== view || this.shown.icon !== icon)) this.remove();
    if (!view || !icon) return;
    if (!this.shown) {
      const shown = { view, icon, text, el: view.addAction(icon, text, (evt) => this.tap(evt, shown.text)) };
      this.shown = shown;
    }
    this.shown.text = text;
    this.shown.el.setAttribute('aria-label', text);
  }

  remove(): void {
    this.shown?.el.remove();
    this.shown = null;
  }
}
