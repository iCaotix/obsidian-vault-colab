import { gitBlobSha, LIMITS, parseConflictPath } from '@vault-colab/shared';
import {
  type App,
  ButtonComponent,
  DropdownComponent,
  debounce,
  ItemView,
  Notice,
  parseYaml,
  TextFileView,
  TFile,
  type ViewStateResult,
  type WorkspaceLeaf,
} from 'obsidian';
import {
  bothOf,
  type Change,
  type Choice,
  canTakeBoth,
  carryChoices,
  changesOf,
  conflictParts,
  contextLines,
  isConflictCopy,
  type Part,
  type Run,
  resolvedText,
  wordRuns,
} from '../conflicts.ts';
import { sizeText, t, tn } from '../i18n/index.ts';
import { imageType, textOf } from '../review.ts';
import { isStructured, parses } from '../sync/merge.ts';
import { type Core, message } from './core.ts';

// The view that resolves a conflict (design doc: Conflict handling). It shows
// the file and its conflict copy side by side, or one above the other where the
// view is narrow. The user makes a choice for each change. Done writes the
// result and deletes the copy. conflicts.ts calculates the result, and
// styles.css has the styles.

export const CONFLICT_VIEW = 'vault-colab-conflict';
const ICON = 'git-compare';

/** Above this size, the view does not compare a text line by line. The user selects one full version. */
const MAX_TEXT_BYTES = 1024 * 1024;

/**
 * The conflict copies of the vault, by path. Copies in hidden folders of
 * Obsidian are not included, because the vault does not list them.
 */
function conflictCopies(app: App): TFile[] {
  return app.vault
    .getFiles()
    .filter((f) => isConflictCopy(f.path))
    .sort((a, b) => a.path.localeCompare(b.path));
}

/** Show conflicts: opens the view on `copy`, or on the first copy. If a view is open, it uses that view. */
export async function showConflicts(app: App, copy?: string): Promise<void> {
  if (!copy && conflictCopies(app).length === 0) {
    new Notice(t('conflicts.none'));
    return;
  }
  const open = app.workspace.getLeavesOfType(CONFLICT_VIEW)[0];
  const leaf = open ?? app.workspace.getLeaf('tab');
  // An open view keeps its conflict if the caller does not give a different one.
  if (copy || !open) await leaf.setViewState({ type: CONFLICT_VIEW, active: true, state: { copy: copy ?? null } });
  await app.workspace.revealLeaf(leaf);
}

/** The two files as the view last read them. */
interface Conflict {
  copy: TFile;
  originalPath: string;
  /** Null when the file does not exist: it was renamed, moved or deleted after the copy was made. */
  original: TFile | null;
  /** The two files as text. Null when the user selects one full version. */
  text: { original: string; copy: string } | null;
  /**
   * The differences. When the user selects a full file, this is one change
   * without lines. If the two files are the same, there are no changes.
   */
  parts: Part[];
  /** The folder is shared as read only. The file does not change, and the user can only delete the copy. */
  readOnly: boolean;
  /** Changes when one of the two files changes. */
  stamp: string;
}

const WHOLE: Change = { kind: 'change', original: [], copy: [] };

/** One of the files changed after the view last read it and before the write. */
class MovedError extends Error {}

const withoutBom = (text: string) => text.replace(/^﻿/, '');
const stampOf = (f: TFile | null) => (f ? `${f.path} ${f.stat.mtime} ${f.stat.size}` : '');

export class ConflictView extends ItemView {
  private readonly core: Core;
  /** The conflict copy that the view shows. Null for the first copy. */
  private path: string | null = null;
  private conflict: Conflict | null = null;
  private choices: (Choice | null)[] = [];
  /** The choices for each copy. They are for a return to a copy, and for a file that changed at the same time. */
  private readonly made = new Map<string, { parts: Part[]; choices: (Choice | null)[] }>();
  /** Increases with each read. Thus the view ignores a slow read of an earlier state. */
  private generation = 0;
  private busy = false;
  /** The result of the last comparison of two full files. `same` is true if they are the same. */
  private compared: { stamp: string; same: boolean } | null = null;
  /** The data that the view last drew. */
  private look = '';
  /**
   * Functions that draw all that depends on the choices again: the buttons, the
   * selected sides and the bar with Done.
   */
  private redraw: (() => void)[] = [];

  constructor(leaf: WorkspaceLeaf, core: Core) {
    super(leaf);
    this.core = core;
    this.icon = ICON;
    this.navigation = false;
  }

  override getViewType(): string {
    return CONFLICT_VIEW;
  }

  override getDisplayText(): string {
    return t('conflict.title');
  }

  override getState(): Record<string, unknown> {
    return { ...super.getState(), copy: this.path };
  }

  override async setState(state: unknown, result: ViewStateResult): Promise<void> {
    const copy = (state as { copy?: unknown } | null)?.copy;
    this.path = typeof copy === 'string' ? copy : null;
    await super.setState(state, result);
    await this.refresh();
  }

  protected override async onOpen(): Promise<void> {
    this.contentEl.addClass('vault-colab-conflict');
    const refresh = debounce(() => void this.refresh(), 200);
    const changed = (...paths: string[]) => {
      const shown = this.conflict;
      if (paths.some((p) => isConflictCopy(p) || p === shown?.originalPath)) refresh();
    };
    const { vault } = this.app;
    this.registerEvent(vault.on('create', (f) => changed(f.path)));
    this.registerEvent(vault.on('modify', (f) => changed(f.path)));
    this.registerEvent(vault.on('delete', (f) => changed(f.path)));
    this.registerEvent(vault.on('rename', (f, from) => changed(f.path, from)));
    // Only the first /me answer tells if a folder is shared as read only.
    this.register(this.core.onMe(refresh));
  }

  /** Read the conflict again, and draw it if it changed. */
  private async refresh(): Promise<void> {
    if (this.busy) return;
    const generation = ++this.generation;
    const copies = conflictCopies(this.app);
    const wanted = copies.find((f) => f.path === this.path);
    if (!wanted && this.conflict && this.conflict.copy.path === this.path) {
      // A different device resolved it, or the user deleted it.
      new Notice(t('conflict.gone', { path: this.path }));
    }
    const copy = wanted ?? copies[0] ?? null;
    let next: Conflict | null = null;
    try {
      next = copy && (await this.read(copy));
    } catch (e) {
      // The file was deleted during the read. Its event starts a new read.
      if (generation === this.generation) new Notice(t('conflict.failed', { error: message(e) }), 10_000);
      return;
    }
    if (generation !== this.generation || this.busy) return;
    this.path = copy?.path ?? null;
    // Each sync calls this function. If there are no changes, the view keeps its focus and its selection.
    const look = JSON.stringify([next?.stamp, next?.readOnly, copies.map((f) => f.path)]);
    if (look === this.look && (next === null) === (this.conflict === null)) return;
    this.look = look;
    this.take(next, copies);
  }

  private async read(copy: TFile): Promise<Conflict> {
    const { vault } = this.app;
    const originalPath = parseConflictPath(copy.path)!.original;
    const original = vault.getAbstractFileByPath(originalPath);
    const mount = this.core.mountOf(originalPath);
    const base = {
      copy,
      originalPath,
      readOnly: this.core.currentVault()?.mounts.find((m) => m.id === mount?.id)?.mode === 'ro',
    };
    if (!(original instanceof TFile)) {
      return { ...base, original: null, text: null, parts: [WHOLE], stamp: stampOf(copy) };
    }
    const stamp = `${stampOf(original)} ${stampOf(copy)}`;
    const bytes = async (f: TFile) => new Uint8Array(await vault.readBinary(f));
    if (Math.max(original.stat.size, copy.stat.size) <= MAX_TEXT_BYTES && !imageType(originalPath)) {
      const [ta, tb] = [textOf(originalPath, await bytes(original)), textOf(originalPath, await bytes(copy))];
      if (ta !== null && tb !== null) {
        return { ...base, original, text: { original: ta, copy: tb }, parts: conflictParts(ta, tb), stamp };
      }
    }
    // Read the files only when they can be the same. Read one file at a time,
    // and only one time for each version, because the files can be videos.
    if (this.compared?.stamp !== stamp) {
      const same =
        original.stat.size === copy.stat.size &&
        (await gitBlobSha(await bytes(original))) === (await gitBlobSha(await bytes(copy)));
      this.compared = { stamp, same };
    }
    return { ...base, original, text: null, parts: this.compared.same ? [] : [WHOLE], stamp };
  }

  /** Show the new data, with the choices that still apply. */
  private take(next: Conflict | null, copies: readonly TFile[]): void {
    const was = this.conflict;
    this.conflict = next;
    if (!next) {
      this.draw(copies);
      return;
    }
    const made = this.made.get(next.copy.path);
    this.choices = next.readOnly
      ? changesOf(next.parts).map(() => 'original')
      : // A choice between full files applies only to the versions that the user saw.
        made && (next.text !== null || was?.stamp === next.stamp)
        ? carryChoices(made.parts, made.choices, next.parts)
        : changesOf(next.parts).map(() => null);
    if (!next.readOnly) this.made.set(next.copy.path, { parts: next.parts, choices: this.choices });
    this.draw(copies);
  }

  private choose(index: number | 'all', choice: Choice): void {
    changesOf(this.conflict!.parts).forEach((c, i) => {
      if (index === 'all') this.choices[i] = choice === 'both' ? bothOf(c) : choice;
      else if (index === i) this.choices[i] = choice;
    });
    for (const draw of this.redraw) draw();
  }

  /** The result that Done writes, and the reason if Done is not possible. */
  private outcome(c: Conflict): { text: string | null; ready: boolean; invalid: boolean } {
    const open = this.choices.includes(null);
    if (!c.text || open) return { text: null, ready: !open, invalid: false };
    const text = resolvedText(c.parts, this.choices)!;
    // A full version is as good as it was before. A combination of lines from
    // the two versions can be incorrect JSON or YAML.
    const whole = text === c.text.original || text === c.text.copy;
    const invalid = !whole && !parses(c.originalPath, text, parseYaml);
    return { text, ready: !invalid, invalid };
  }

  // ---------------------------------------------------------------- Done

  private async done(): Promise<void> {
    const c = this.conflict;
    if (!c || this.busy || !this.outcome(c).ready) return;
    this.busy = true;
    for (const draw of this.redraw) draw();
    let finished = false;
    try {
      await this.resolve(c);
      finished = true;
    } catch (e) {
      if (e instanceof MovedError) new Notice(t('conflict.moved'), 10_000);
      else new Notice(t('conflict.failed', { error: message(e) }), 10_000);
    } finally {
      this.busy = false;
    }
    if (!finished) {
      await this.refresh();
      for (const draw of this.redraw) draw();
      return;
    }
    this.made.delete(c.copy.path);
    this.conflict = null;
    new Notice(t('conflict.done', { path: c.originalPath }));
    if (conflictCopies(this.app).length > 0) {
      this.path = null;
      await this.refresh();
      return;
    }
    // This was the last conflict. The file opens in the position of the view.
    const file = this.app.vault.getAbstractFileByPath(c.originalPath);
    if (file instanceof TFile) await this.leaf.openFile(file);
    else await this.refresh();
  }

  /**
   * Write the result, then delete the copy. With this sequence, an error
   * between the two steps causes no loss of data.
   */
  private async resolve(c: Conflict): Promise<void> {
    const { vault, fileManager } = this.app;
    // The text that the user typed in the last two seconds is in the editor, but not in the file.
    await this.saveEditors([c.originalPath, c.copy.path]);
    const now = vault.getAbstractFileByPath(c.copy.path) === c.copy ? await this.read(c.copy) : null;
    const same =
      now &&
      now.original === c.original &&
      now.readOnly === c.readOnly &&
      (c.text ? now.text?.original === c.text.original && now.text.copy === c.text.copy : now.stamp === c.stamp);
    if (!same) throw new MovedError();

    if (!c.original) {
      if (this.choices[0] === 'copy') {
        await fileManager.renameFile(c.copy, c.originalPath);
        return;
      }
    } else if (c.text) {
      const { text } = this.outcome(c);
      if (text !== null && text !== c.text.original) {
        const before = c.text.original;
        // Compare the file again during the write, because a sync or a different window can change it first.
        await vault.process(c.original, (data) => {
          if (withoutBom(data) !== before) throw new MovedError();
          return text;
        });
      }
    } else if (this.choices[0] === 'copy') {
      if (c.copy.stat.size > LIMITS.pieceBytes) {
        // Do not read the file into memory: the copy gets the name of the
        // original. If this stops between the two steps, the service still has
        // the original.
        await vault.delete(c.original);
        await fileManager.renameFile(c.copy, c.originalPath);
        return;
      }
      await vault.modifyBinary(c.original, await vault.readBinary(c.copy));
    }
    await fileManager.trashFile(c.copy);
  }

  private async saveEditors(paths: readonly string[]): Promise<void> {
    const views: TextFileView[] = [];
    this.app.workspace.iterateAllLeaves(({ view }) => {
      if (view instanceof TextFileView && view.file && paths.includes(view.file.path)) views.push(view);
    });
    for (const view of views) await view.save();
  }

  // ---------------------------------------------------------------- Drawing

  private draw(copies: readonly TFile[]): void {
    const c = this.conflict;
    const scrolled = this.contentEl.querySelector('.vault-colab-conflict-body')?.scrollTop ?? 0;
    const sameFile = this.contentEl.dataset.copy === c?.copy.path;
    this.redraw = [];
    this.contentEl.empty();
    this.contentEl.dataset.copy = c?.copy.path ?? '';
    // The bar is above the text. At the bottom, the status bar of Obsidian or the navigation bar of a phone hides it.
    const bar = c && this.contentEl.createDiv({ cls: 'vault-colab-conflict-actions' });
    const body = this.contentEl.createDiv({ cls: 'vault-colab-conflict-body' });
    if (!c || !bar) {
      body.createDiv({ cls: 'vault-colab-conflict-none', text: t('conflicts.none') });
      return;
    }
    const inner = body.createDiv({ cls: 'vault-colab-conflict-inner' });
    this.drawHead(inner, c, copies);
    const changes = changesOf(c.parts).length;
    if (changes > 0) this.drawColumns(inner, c);
    if (c.text) this.drawParts(inner, c, changes);
    else if (changes > 0) this.drawWhole(inner, c);
    this.drawActions(bar, c, changes);
    for (const draw of this.redraw) draw();
    if (sameFile) body.scrollTop = scrolled;
  }

  private copyLabel(c: Conflict): string {
    const { username } = parseConflictPath(c.copy.path)!;
    return username === this.core.settings.username ? t('conflict.yourCopy') : t('conflict.copyBy', { user: username });
  }

  private drawHead(el: HTMLElement, c: Conflict, copies: readonly TFile[]): void {
    const head = el.createDiv({ cls: 'vault-colab-conflict-head' });
    const slash = c.originalPath.lastIndexOf('/');
    head.createDiv({ cls: 'vault-colab-conflict-name', text: c.originalPath.slice(slash + 1) });
    if (slash > 0) head.createDiv({ cls: 'vault-colab-conflict-folder', text: c.originalPath.slice(0, slash) });
    if (copies.length > 1) {
      const row = head.createDiv({ cls: 'vault-colab-conflict-pick' });
      row.createSpan({ text: tn('conflict.count', copies.length) });
      const pick = new DropdownComponent(row);
      for (const f of copies) pick.addOption(f.path, f.path);
      pick.setValue(c.copy.path).onChange((path) => {
        this.path = path;
        this.conflict = null;
        void this.refresh();
      });
      pick.selectEl.setAttr('aria-label', t('conflict.pick'));
    }
    const intro = !changesOf(c.parts).length
      ? t('conflict.introSame')
      : c.readOnly
        ? t('conflict.introReadOnly')
        : !c.original
          ? t('conflict.introMissing')
          : c.text
            ? t('conflict.intro')
            : t('conflict.introWhole');
    el.createEl('p', { cls: 'vault-colab-conflict-intro', text: intro });
    if (!c.readOnly && c.text && changesOf(c.parts).length > 1) {
      const all = el.createDiv({ cls: 'vault-colab-conflict-all' });
      all.createSpan({ text: t('conflict.all') });
      this.drawChoices(all, c, 'all', !isStructured(c.originalPath));
    }
  }

  /** The names above the two columns. Where one side is above the other, each side shows its own name. */
  private drawColumns(el: HTMLElement, c: Conflict): void {
    const row = el.createDiv({ cls: 'vault-colab-conflict-columns' });
    row.createDiv({ text: t('conflict.original') });
    row.createDiv({ text: this.copyDated(c) });
  }

  private copyDated(c: Conflict): string {
    const { day } = parseConflictPath(c.copy.path)!;
    // Use noon. Thus the date is correct in all time zones.
    return `${this.copyLabel(c)}, ${new Date(`${day}T12:00:00`).toLocaleDateString()}`;
  }

  /** The buttons of one change, or of all the changes. */
  private drawChoices(el: HTMLElement, c: Conflict, index: number | 'all', both: boolean): void {
    const group = el.createDiv({ cls: 'vault-colab-conflict-choices', attr: { role: 'group' } });
    const label =
      index === 'all' ? t('conflict.all') : t('conflict.change', { n: index + 1, total: this.choices.length });
    group.setAttr('aria-label', label);
    const names: [Choice, string][] = c.original
      ? [
          ['original', t('conflict.original')],
          ['copy', t('conflict.copy')],
        ]
      : [
          ['original', t('conflict.deleteCopy')],
          ['copy', t('conflict.keepCopy')],
        ];
    if (both) names.push(['both', t('conflict.both')]);
    for (const [choice, text] of names) {
      const button = group.createEl('button', { text });
      button.addEventListener('click', () => this.choose(index, choice));
      this.redraw.push(() => {
        button.disabled = this.busy;
        if (index === 'all') return;
        const on = this.choices[index] === choice;
        // A class of Obsidian. Thus themes and phones also apply their style to a selected button.
        button.toggleClass('mod-cta', on);
        button.setAttr('aria-pressed', String(on));
      });
    }
  }

  private drawParts(el: HTMLElement, c: Conflict, total: number): void {
    const structured = isStructured(c.originalPath);
    const list = el.createDiv({ cls: 'vault-colab-conflict-parts' });
    list.toggleClass('is-code', !/\.(md|txt)$/i.test(c.originalPath));
    let n = 0;
    c.parts.forEach((part, i) => {
      if (part.kind === 'change') {
        const index = n++;
        const { original, copy } = wordRuns(part);
        const card = this.drawCard(list, c, index, total, !structured && canTakeBoth(part));
        this.drawLines(this.drawSide(card, index, 'original', t('conflict.original')), part.original, original);
        this.drawLines(this.drawSide(card, index, 'copy', this.copyLabel(c)), part.copy, copy);
        return;
      }
      const { head, skipped, tail } = contextLines(part.lines, { first: i === 0, last: i === c.parts.length - 1 });
      const same = list.createDiv({ cls: 'vault-colab-conflict-same' });
      if (head.length > 0) same.createDiv({ cls: 'vault-colab-conflict-text', text: head.join('\n') });
      if (skipped > 0)
        same.createDiv({ cls: 'vault-colab-conflict-skipped', text: tn('unsaved.unchangedLines', skipped) });
      if (tail.length > 0) same.createDiv({ cls: 'vault-colab-conflict-text', text: tail.join('\n') });
    });
  }

  private drawCard(el: HTMLElement, c: Conflict, index: number, total: number, both: boolean): HTMLElement {
    const card = el.createDiv({ cls: 'vault-colab-conflict-change' });
    if (!c.readOnly) {
      const bar = card.createDiv({ cls: 'vault-colab-conflict-bar' });
      bar.createSpan({ text: total > 1 ? t('conflict.change', { n: index + 1, total }) : t('conflict.choose') });
      this.drawChoices(bar, c, index, both);
    }
    return card.createDiv({ cls: 'vault-colab-conflict-sides' });
  }

  /** One version of a change. It has a mark when the user selects it, and is dim when the other version is selected. */
  private drawSide(el: HTMLElement, index: number, side: 'original' | 'copy', label: string): HTMLElement {
    const box = el.createDiv({ cls: `vault-colab-conflict-side is-${side}` });
    box.createDiv({ cls: 'vault-colab-conflict-label', text: label });
    this.redraw.push(() => {
      const choice = this.choices[index] ?? null;
      box.toggleClass('is-taken', choice === side || choice === 'both');
      box.toggleClass('is-left', choice !== null && choice !== side && choice !== 'both');
    });
    return box;
  }

  private drawLines(el: HTMLElement, lines: readonly string[], runs: readonly Run[]): void {
    if (lines.length === 0) {
      el.createDiv({ cls: 'vault-colab-conflict-nothing', text: t('conflict.nothingHere') });
      return;
    }
    if (lines.every((l) => l.trim() === '')) {
      el.createDiv({ cls: 'vault-colab-conflict-nothing', text: tn('conflict.emptyLines', lines.length) });
      return;
    }
    const text = el.createDiv({ cls: 'vault-colab-conflict-text' });
    for (const run of runs) {
      if (run.changed) text.createSpan({ cls: 'vault-colab-conflict-word', text: run.text });
      else text.appendText(run.text);
    }
  }

  /** Pictures, PDFs and files that are not text: show the two versions, and the user selects one. */
  private drawWhole(el: HTMLElement, c: Conflict): void {
    const sides = this.drawCard(el.createDiv({ cls: 'vault-colab-conflict-parts' }), c, 0, 1, false);
    for (const [side, file, label] of [
      ['original', c.original, t('conflict.original')],
      ['copy', c.copy, this.copyLabel(c)],
    ] as const) {
      const box = this.drawSide(sides, 0, side, label);
      if (!file) {
        box.createDiv({ cls: 'vault-colab-conflict-nothing', text: t('conflict.missing') });
        continue;
      }
      if (imageType(file.path)) {
        box.createEl('img', { attr: { src: this.app.vault.getResourcePath(file), alt: file.name } });
      }
      const info = box.createDiv({ cls: 'vault-colab-conflict-file' });
      info.createSpan({ text: `${sizeText(file.stat.size)}, ${new Date(file.stat.mtime).toLocaleString()}` });
      new ButtonComponent(info).setButtonText(t('conflict.open')).onClick(() => this.openInTab(file));
    }
  }

  /**
   * Do not use the name `open`. Obsidian opens all views through a method with
   * that name, but its types do not include it.
   */
  private openInTab(file: TFile): void {
    void this.app.workspace.getLeaf('tab').openFile(file);
  }

  /** Done is first, at the left. Notices show above the top right corner of the view, one after each Done. */
  private drawActions(el: HTMLElement, c: Conflict, total: number): void {
    const done = new ButtonComponent(el)
      .setButtonText(t('conflict.doneButton'))
      .setCta()
      .onClick(() => void this.done());
    const { original } = c;
    if (original) {
      new ButtonComponent(el).setButtonText(t('conflict.openFile')).onClick(() => this.openInTab(original));
    }
    const status = el.createDiv({ cls: 'vault-colab-conflict-status', attr: { role: 'status' } });
    this.redraw.push(() => {
      const { ready, invalid } = this.outcome(c);
      const chosen = this.choices.filter((x) => x !== null).length;
      done.setDisabled(!ready || this.busy);
      status.toggleClass('mod-warning', invalid);
      status.setText(
        invalid ? t('conflict.invalid') : total > 0 && !c.readOnly ? t('conflict.chosen', { n: chosen, total }) : '',
      );
    });
  }
}
