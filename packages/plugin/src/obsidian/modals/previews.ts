import type { Setting } from 'obsidian';
import { sizeText, t, tn } from '../../i18n/index.ts';
import type { Preview } from '../../review.ts';

/** The labels of the two sides of a preview, also for a side without a file. */
export interface Sides {
  before: string;
  after: string;
  noBefore: string;
  noAfter: string;
}

export interface FileRow {
  name: string;
  description: string;
  /** A click on the name shows it. Without it, the row has no details. */
  show?: () => Promise<Preview>;
}

/** The rows of files in a dialog. Each can show the diff of its file. */
export class FileRows {
  private readonly sides: Sides;
  private readonly urls: string[] = [];

  constructor(sides: Sides) {
    this.sides = sides;
  }

  /** Use this when the dialog closes. */
  revoke(): void {
    for (const url of this.urls) URL.revokeObjectURL(url);
  }

  /** Returns the line, for a checkbox or a button. */
  add(parent: HTMLElement, row: FileRow): HTMLElement {
    const { show } = row;
    return expandable(parent, row.name, row.description, show && ((el) => this.load(el, show)));
  }

  private load(el: HTMLElement, show: () => Promise<Preview>): void {
    el.setText(t('unsaved.loading'));
    show().then(
      (p) => this.render(el, p),
      (err: unknown) =>
        el.setText(t('unsaved.loadFailed', { error: err instanceof Error ? err.message : String(err) })),
    );
  }

  private render(el: HTMLElement, p: Preview): void {
    const { sides } = this;
    el.empty();
    if (p.kind === 'text') {
      const pre = el.createEl('pre', { cls: 'vault-collab-diff' });
      for (const l of p.lines) {
        if ('skipped' in l) pre.createDiv({ cls: 'is-skipped', text: tn('unsaved.unchangedLines', l.skipped) });
        else {
          const cls = l.kind === '+' ? 'is-added' : l.kind === '-' ? 'is-removed' : '';
          pre.createDiv({ cls, text: `${l.kind} ${l.text}` });
        }
      }
      if (p.lines.length === 0) el.createEl('p', { text: t('unsaved.noLinesChanged') });
      return;
    }
    if (p.kind === 'image') {
      const both = el.createDiv({ cls: 'vault-collab-pictures' });
      for (const [label, bytes, missing] of [
        [sides.before, p.before, sides.noBefore],
        [sides.after, p.after, sides.noAfter],
      ] as const) {
        const side = both.createDiv();
        side.createDiv({ text: label, cls: 'setting-item-description' });
        if (!bytes) {
          side.createDiv({ text: missing });
          continue;
        }
        const url = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: p.type }));
        this.urls.push(url);
        side.createEl('img', { attr: { src: url } });
      }
      return;
    }
    const before = p.before === null ? sides.noBefore : sizeText(p.before);
    const after = p.after === null ? sides.noAfter : sizeText(p.after);
    el.createEl('p', { text: `${sides.before}: ${before}. ${sides.after}: ${after}.` });
  }
}

/** A row whose details open with a click on the name. `fill` runs at the first click. Returns the line. */
export function expandable(
  parent: HTMLElement,
  name: string,
  description: string,
  fill?: (details: HTMLElement) => void,
): HTMLElement {
  const row = parent.createDiv({ cls: 'vault-collab-file' });
  const line = row.createDiv({ cls: 'vault-collab-file-line' });
  const info = line.createDiv({ cls: 'vault-collab-file-info' });
  if (!fill) info.createDiv({ text: name });
  else {
    const link = info.createEl('a', { text: name, href: '#' });
    const details = row.createDiv({ cls: 'vault-collab-file-details' });
    details.hide();
    let filled = false;
    link.addEventListener('click', (e) => {
      e.preventDefault();
      if (details.isShown()) {
        details.hide();
        return;
      }
      details.show();
      if (!filled) fill(details);
      filled = true;
    });
  }
  info.createDiv({ text: description, cls: 'setting-item-description' });
  return line;
}

/** The checkboxes of a dialog with a button for all of them. */
export class Ticks {
  private readonly boxes: { box: HTMLInputElement; set: (ticked: boolean) => void }[] = [];

  /** At the start of the line. */
  add(line: HTMLElement, set: (ticked: boolean) => void): void {
    // The label makes the area for a finger larger than the box.
    const label = line.createEl('label', { cls: 'vault-collab-tick', prepend: true });
    const box = label.createEl('input', { type: 'checkbox' });
    box.addEventListener('change', () => set(box.checked));
    this.boxes.push({ box, set });
  }

  /** Adds the button that selects all, or clears all if all are selected. */
  addButton(row: Setting): void {
    if (this.boxes.length < 2) return;
    row.addButton((b) => {
      // The handler must not return the button. Obsidian waits for the result, and
      // a component has a `then` that gives the component again, without an end.
      b.setButtonText(t('unsaved.tickAll')).onClick(() => {
        const ticked = !this.boxes.every((x) => x.box.checked);
        for (const x of this.boxes) {
          x.box.checked = ticked;
          x.set(ticked);
        }
        b.setButtonText(t(ticked ? 'unsaved.untickAll' : 'unsaved.tickAll'));
      });
    });
  }
}
