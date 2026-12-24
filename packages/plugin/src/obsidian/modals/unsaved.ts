import type { UnsavedFile } from '@vault-collab/shared';
import { type App, Notice, Setting } from 'obsidian';
import { t } from '../../i18n/index.ts';
import { changedByText, type Preview, type UnsavedAction, type UnsavedGroup } from '../../review.ts';
import { button, FormModal } from './form.ts';
import { FileRows, Ticks } from './previews.ts';
import { messageField } from './save-message.ts';

/** The changes that the next Save commits (docs/design/working-copy.md, Reviewing before a save). */
export class UnsavedModal extends FormModal<UnsavedAction> {
  private readonly groups: UnsavedGroup[];
  private readonly show: (group: UnsavedGroup, file: UnsavedFile) => Promise<Preview>;
  private readonly ticked = new Map<number, Set<string>>();
  private readonly ticks = new Ticks();
  private readonly rows = new FileRows({
    before: t('unsaved.onBranch'),
    after: t('unsaved.unsaved'),
    noBefore: t('unsaved.newFile'),
    noAfter: t('change.deleted'),
  });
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
    const tickAll = new Setting(this.contentEl).setDesc(t('unsaved.intro'));
    for (const group of this.groups) this.renderGroup(group);
    this.ticks.addButton(tickAll);
    if (this.groups.some((g) => !g.readOnly && g.files.length > 0)) {
      messageField(this.contentEl, (v) => {
        this.message = v;
      });
    }
    new Setting(this.contentEl)
      .addButton(button(t('unsaved.revertTicked'), () => this.act('revert'), 'delete'))
      .addButton(button(t('unsaved.saveTicked'), () => this.act('save'), 'main'));
  }

  override onClose(): void {
    this.rows.revoke();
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
    new Setting(this.contentEl).setName(heading).setHeading();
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
      const shown = file.old_path ? `${group.folder}${file.old_path} → ${file.path}` : group.folder + file.path;
      const by = changedByText(file);
      const last = file.changed_by
        .map((c) => c.changed_at)
        .sort()
        .at(-1);
      const when = last ? new Date(last).toLocaleString() : '';
      const kind = file.same_content ? t('change.sameContent') : t(`change.${file.change}`);
      const change = [kind, by && t('unsaved.by', { names: by })].filter(Boolean).join(' ');
      const line = this.rows.add(this.contentEl, {
        name: shown,
        description: [change, when].filter(Boolean).join(', '),
        show: () => this.show(group, file),
      });
      if (group.readOnly) continue;
      this.ticks.add(line, (on) => void (on ? ticked.add(file.path) : ticked.delete(file.path)));
    }
  }
}
