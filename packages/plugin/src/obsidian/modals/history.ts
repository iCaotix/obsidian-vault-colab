import type {
  DeletedFile,
  DeletedResponse,
  FileHistoryResponse,
  FileVersionInfo,
  SavedCommit,
} from '@vault-collab/shared';
import { type App, Notice, Setting } from 'obsidian';
import { t, tn } from '../../i18n/index.ts';
import type { Preview } from '../../review.ts';
import { button, FormModal } from './form.ts';
import { expandable, FileRows, Ticks } from './previews.ts';

// The dialogs of the history (docs/design/history.md).

const when = (at: string) => new Date(at).toLocaleString();
const rowButton = (line: HTMLElement, text: string, run: () => void) =>
  line.createEl('button', { text, cls: 'vault-collab-file-button' }).addEventListener('click', run);

/** The versions of one file. The answer is the version to restore. */
export class FileHistoryModal extends FormModal<FileVersionInfo> {
  private readonly path: string;
  private readonly history: FileHistoryResponse;
  private readonly show: (version: FileVersionInfo) => Promise<Preview>;
  private readonly rows = new FileRows({
    before: t('history.thisVersion'),
    after: t('history.now'),
    noBefore: t('change.deleted'),
    noAfter: t('change.deleted'),
  });

  constructor(
    app: App,
    path: string,
    history: FileHistoryResponse,
    show: (version: FileVersionInfo) => Promise<Preview>,
  ) {
    super(app);
    this.path = path;
    this.history = history;
    this.show = show;
  }

  override onOpen(): void {
    const { current, versions, more } = this.history;
    this.titleEl.setText(t('history.title', { file: this.path }));
    this.contentEl.createEl('p', { text: t(versions.length > 0 ? 'history.intro' : 'history.none') });
    const now = versions.find((v) => v.sha !== null && v.sha === current?.sha);
    for (const v of versions) {
      const isCurrent = v.sha !== null && v.sha === current?.sha;
      const change = v.path === this.path ? t(`change.${v.change}`) : `${t(`change.${v.change}`)}, ${v.path}`;
      const line = this.rows.add(this.contentEl, {
        name: v === now ? t('history.current', { time: when(v.at) }) : when(v.at),
        description: [v.author, v.message, change].join(' · '),
        ...(v.sha === null || isCurrent ? {} : { show: () => this.show(v) }),
      });
      if (v.sha !== null && !isCurrent) rowButton(line, t('history.restore'), () => this.finish(v));
    }
    if (more) this.contentEl.createEl('p', { text: t('history.more') });
  }

  override onClose(): void {
    this.rows.revoke();
    super.onClose();
  }
}

/** The answer is the files to restore. */
export class DeletedFilesModal extends FormModal<DeletedFile[]> {
  private readonly deleted: DeletedResponse;
  private readonly show: (file: DeletedFile) => Promise<Preview>;
  private readonly rows = new FileRows({
    before: t('history.thisVersion'),
    after: t('history.now'),
    noBefore: t('change.deleted'),
    noAfter: t('change.deleted'),
  });

  constructor(app: App, deleted: DeletedResponse, show: (file: DeletedFile) => Promise<Preview>) {
    super(app);
    this.deleted = deleted;
    this.show = show;
  }

  override onOpen(): void {
    const { files, more } = this.deleted;
    this.titleEl.setText(t('deletedFiles.title'));
    if (files.length === 0) {
      this.contentEl.createEl('p', { text: t('deletedFiles.none') });
      return;
    }
    const top = new Setting(this.contentEl).setDesc(t('deletedFiles.intro'));
    const ticks = new Ticks();
    const ticked = new Set<DeletedFile>();
    for (const file of files) {
      const how =
        file.reason === 'force-push'
          ? t('deletedFiles.forcePush')
          : [file.author, file.at && when(file.at), file.reason === 'unsaved' && t('deletedFiles.unsaved')]
              .filter(Boolean)
              .join(' · ');
      const line = this.rows.add(this.contentEl, { name: file.path, description: how, show: () => this.show(file) });
      ticks.add(line, (on) => void (on ? ticked.add(file) : ticked.delete(file)));
    }
    ticks.addButton(top);
    if (more) this.contentEl.createEl('p', { text: t('history.more') });
    new Setting(this.contentEl).addButton(
      button(
        t('deletedFiles.restore'),
        () => {
          if (ticked.size === 0) new Notice(t('unsaved.tickFirst'));
          else this.finish(files.filter((f) => ticked.has(f)));
        },
        'main',
      ),
    );
  }

  override onClose(): void {
    this.rows.revoke();
    super.onClose();
  }
}

/** The answer is the save to undo. */
export class UndoSaveModal extends FormModal<SavedCommit> {
  private readonly commits: readonly SavedCommit[];

  constructor(app: App, commits: readonly SavedCommit[]) {
    super(app);
    this.commits = commits;
  }

  override onOpen(): void {
    this.titleEl.setText(t('undo.title'));
    this.contentEl.createEl('p', { text: t(this.commits.length > 0 ? 'undo.intro' : 'undo.none') });
    for (const c of this.commits) {
      const description = [c.author, when(c.at), tn('files', c.file_count)].join(' · ');
      const line = expandable(this.contentEl, c.message || c.commit.slice(0, 12), description, (el) => {
        const list = el.createEl('ul');
        for (const f of c.files) list.createEl('li', { text: `${f.path}, ${t(`change.${f.change}`)}` });
        const rest = c.file_count - c.files.length;
        if (rest > 0) list.createEl('li', { text: t('deletions.more', { n: rest }) });
      });
      if (c.can_undo) rowButton(line, t('undo.button'), () => this.finish(c));
    }
  }
}
