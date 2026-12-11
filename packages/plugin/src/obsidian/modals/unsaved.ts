import type { UnsavedFile } from '@vault-colab/shared';
import { type App, Notice, Setting } from 'obsidian';
import { t, tn } from '../../i18n/index.ts';
import { changedByText, type Preview } from '../../review.ts';
import { FormModal } from './form.ts';
import { messageField } from './save-message.ts';

/** One mount's unsaved files, for the list of what the next Save commits. */
export interface UnsavedGroup {
  mountId: number;
  /** "This vault", or the shared folder's name. */
  label: string;
  /** Where the mount's files are in this vault: '' or `<name>/`. */
  folder: string;
  readOnly: boolean;
  files: UnsavedFile[];
  /** Why the list could not be read, instead of files. */
  error?: string;
}

/** What to do with the ticked files: their mount paths, per mount. */
export interface UnsavedAction {
  kind: 'save' | 'revert';
  paths: Map<number, string[]>;
  /** For a save: the commit message, or '' for the one the service makes up. */
  message: string;
}

const sizeText = (n: number) =>
  n < 1024 ? `${n} B` : n < 1024 ** 2 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 ** 2).toFixed(1)} MB`;

/**
 * What the next Save commits (TODO: Features): every unsaved file of the
 * vault, who changed it, and its diff on a click. Ticked files can be saved
 * on their own, or reverted to the branch's version.
 */
export class UnsavedModal extends FormModal<UnsavedAction> {
  private readonly groups: UnsavedGroup[];
  private readonly show: (group: UnsavedGroup, file: UnsavedFile) => Promise<Preview>;
  private readonly ticked = new Map<number, Set<string>>();
  /** Every checkbox, for Tick all. */
  private readonly boxes: { box: HTMLInputElement; set: Set<string>; path: string }[] = [];
  private readonly urls: string[] = [];
  private message = '';

  constructor(app: App, groups: UnsavedGroup[], show: (group: UnsavedGroup, file: UnsavedFile) => Promise<Preview>) {
    super(app);
    this.groups = groups;
    this.show = show;
  }

  override onOpen(): void {
    this.titleEl.setText(t('unsaved.title'));
    const files = this.groups.reduce((n, g) => n + g.files.length, 0);
    if (files === 0 && this.groups.every((g) => !g.error)) {
      this.contentEl.createEl('p', { text: t('unsaved.nothing') });
      return;
    }
    this.contentEl.createEl('p', { text: t('unsaved.intro') });
    const tickAll = new Setting(this.contentEl);
    for (const group of this.groups) this.renderGroup(group);
    if (this.boxes.length > 1) {
      tickAll.addButton((b) => {
        b.setButtonText(t('unsaved.tickAll')).onClick(() => {
          const all = this.boxes.every((x) => x.box.checked);
          for (const x of this.boxes) {
            x.box.checked = !all;
            if (x.box.checked) x.set.add(x.path);
            else x.set.delete(x.path);
          }
          b.setButtonText(t(all ? 'unsaved.tickAll' : 'unsaved.untickAll'));
        });
      });
    } else tickAll.settingEl.remove();
    if (this.groups.some((g) => !g.readOnly && g.files.length > 0)) {
      messageField(this.contentEl, (v) => {
        this.message = v;
      });
    }
    new Setting(this.contentEl)
      .addButton((b) =>
        b
          .setButtonText(t('unsaved.revertTicked'))
          .setWarning()
          .onClick(() => this.act('revert')),
      )
      .addButton((b) =>
        b
          .setButtonText(t('unsaved.saveTicked'))
          .setCta()
          .onClick(() => this.act('save')),
      );
  }

  override onClose(): void {
    for (const url of this.urls) URL.revokeObjectURL(url);
    super.onClose();
  }

  private act(kind: UnsavedAction['kind']): void {
    const paths = new Map<number, string[]>();
    for (const [id, set] of this.ticked) if (set.size > 0) paths.set(id, [...set]);
    if (paths.size === 0) {
      new Notice(t('unsaved.tickFirst'));
      return;
    }
    this.finish({ kind, paths, message: this.message });
  }

  private renderGroup(group: UnsavedGroup): void {
    const heading = group.readOnly ? t('unsaved.readOnlyHeading', { label: group.label }) : group.label;
    this.contentEl.createEl('h4', { text: heading });
    if (group.error) {
      this.contentEl.createEl('p', { text: group.error, cls: 'mod-warning' });
      return;
    }
    if (group.files.length === 0) {
      this.contentEl.createEl('p', { text: t('unsaved.none') });
      return;
    }
    const ticked = new Set<string>();
    this.ticked.set(group.mountId, ticked);
    for (const file of group.files) {
      const row = this.contentEl.createDiv();
      const line = row.createDiv();
      line.style.display = 'flex';
      line.style.gap = '0.5em';
      line.style.alignItems = 'baseline';
      if (!group.readOnly) {
        const box = line.createEl('input', { type: 'checkbox' });
        this.boxes.push({ box, set: ticked, path: file.path });
        box.addEventListener('change', () => {
          if (box.checked) ticked.add(file.path);
          else ticked.delete(file.path);
        });
      }
      line.createSpan({ text: t(`change.${file.change}`), cls: 'setting-item-description' });
      const shown = file.old_path ? `${group.folder}${file.old_path} → ${file.path}` : group.folder + file.path;
      const name = line.createEl('a', { text: shown, href: '#' });
      const by = changedByText(file);
      const last = file.changed_by
        .map((c) => c.changed_at)
        .sort()
        .at(-1);
      const when = last ? new Date(last).toLocaleString() : '';
      line.createSpan({
        text: [by && t('unsaved.by', { names: by }), when].filter(Boolean).join(', '),
        cls: 'setting-item-description',
      });
      const details = row.createDiv();
      details.hide();
      let loaded = false;
      name.addEventListener('click', (e) => {
        e.preventDefault();
        if (details.isShown()) {
          details.hide();
          return;
        }
        details.show();
        if (loaded) return;
        loaded = true;
        details.setText(t('unsaved.loading'));
        this.show(group, file).then(
          (p) => this.renderPreview(details, p),
          (err: unknown) =>
            details.setText(t('unsaved.loadFailed', { error: err instanceof Error ? err.message : String(err) })),
        );
      });
    }
  }

  private renderPreview(el: HTMLElement, p: Preview): void {
    el.empty();
    if (p.kind === 'text') {
      const pre = el.createEl('pre');
      pre.style.whiteSpace = 'pre-wrap';
      pre.style.userSelect = 'text';
      for (const l of p.lines) {
        if ('skipped' in l) {
          const s = pre.createDiv({ text: tn('unsaved.unchangedLines', l.skipped) });
          s.style.color = 'var(--text-faint)';
          continue;
        }
        const d = pre.createDiv({ text: `${l.kind} ${l.text}` });
        if (l.kind === '+') d.style.color = 'var(--text-success)';
        if (l.kind === '-') d.style.color = 'var(--text-error)';
      }
      if (p.lines.length === 0) el.createEl('p', { text: t('unsaved.noLinesChanged') });
      return;
    }
    if (p.kind === 'image') {
      const both = el.createDiv();
      both.style.display = 'flex';
      both.style.gap = '1em';
      for (const [label, bytes, missing] of [
        [t('unsaved.onBranch'), p.before, t('unsaved.newFile')],
        [t('unsaved.unsaved'), p.after, t('change.deleted')],
      ] as const) {
        const side = both.createDiv();
        side.style.flex = '1';
        side.createDiv({ text: label, cls: 'setting-item-description' });
        if (!bytes) {
          side.createDiv({ text: missing });
          continue;
        }
        const url = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: p.type }));
        this.urls.push(url);
        const img = side.createEl('img', { attr: { src: url } });
        img.style.maxWidth = '100%';
      }
      return;
    }
    const before = p.before === null ? t('unsaved.newFile') : sizeText(p.before);
    const after = p.after === null ? t('change.deleted') : sizeText(p.after);
    el.createEl('p', { text: t('unsaved.sizes', { before, after }) });
  }
}
