import { SNAPSHOT_DAYS } from '@vault-collab/shared';
import { type App, Modal, Setting } from 'obsidian';
import { t, tn } from '../../i18n/index.ts';
import { button, copyButton, SCOPE } from './form.ts';

/** What the dialog shows while the plugin makes the page. */
export interface WebPageDialog {
  /** True after the user closed the dialog. Then the plugin uploads nothing. */
  readonly closed: boolean;
  status(text: string): void;
  /** Lists the notes from outside. Resolves false if the user cancels. */
  confirmOutside(paths: string[]): Promise<boolean>;
  done(link: string, expiresAt: string | null, missing: number): void;
  fail(message: string): void;
}

const DAY_TEXT = { 1: 'webPage.day', 7: 'webPage.week', 30: 'webPage.month' } as const;

/**
 * docs/design/web-pages.md, How it works. For an update there is nothing to
 * select. Thus the dialog starts immediately and shows only the progress.
 */
export class WebPageModal extends Modal implements WebPageDialog {
  private readonly name: string;
  private readonly isUpdate: boolean;
  /** The service URL is plain HTTP, not on localhost. */
  private readonly plainHttp: boolean;
  private readonly run: (days: number | null, dialog: WebPageDialog) => Promise<void>;
  private days: number | null = 7;
  private statusEl: HTMLElement | null = null;
  private cancel: (() => void) | null = null;
  closed = false;

  constructor(
    app: App,
    name: string,
    kind: { update: boolean; plainHttp: boolean },
    run: (days: number | null, dialog: WebPageDialog) => Promise<void>,
  ) {
    super(app);
    this.modalEl.addClass(SCOPE);
    this.name = name;
    this.isUpdate = kind.update;
    this.plainHttp = kind.plainHttp;
    this.run = run;
  }

  override onOpen(): void {
    this.titleEl.setText(t(this.isUpdate ? 'webPage.updateTitle' : 'webPage.title'));
    if (this.isUpdate) {
      this.start();
      return;
    }
    const c = this.contentEl;
    c.createEl('p', { text: t('webPage.intro', { name: this.name }) });
    c.createEl('p', { text: t('webPage.operator'), cls: 'setting-item-description' });
    if (this.plainHttp) c.createEl('p', { text: t('webPage.plainHttp'), cls: 'mod-warning' });
    new Setting(c)
      .setName(t('webPage.expires'))
      .setDesc(t('webPage.expiresDesc'))
      .addDropdown((d) => {
        for (const days of SNAPSHOT_DAYS)
          d.addOption(String(days), t(days === null ? 'webPage.never' : DAY_TEXT[days]));
        d.setValue(String(this.days)).onChange((v) => {
          this.days = v === 'null' ? null : Number(v);
        });
      });
    new Setting(c).addButton(button(t('webPage.create'), () => this.start(), 'main'));
  }

  private start(): void {
    this.contentEl.empty();
    this.statusEl = this.contentEl.createEl('p');
    void this.run(this.days, this);
  }

  status(text: string): void {
    this.statusEl?.setText(text);
  }

  confirmOutside(paths: string[]): Promise<boolean> {
    return new Promise((resolve) => {
      const c = this.contentEl;
      c.empty();
      c.createEl('p', { text: t('webPage.outside', { name: this.name }) });
      const list = c.createEl('ul');
      for (const path of paths) list.createEl('li', { text: path });
      const row = new Setting(c);
      row.addButton(button(t('button.notNow'), () => this.close())).addButton(
        button(
          t('webPage.continue'),
          () => {
            this.cancel = null;
            c.empty();
            this.statusEl = c.createEl('p');
            resolve(true);
          },
          'main',
        ),
      );
      // Closing the dialog is the same as Not now.
      this.cancel = () => resolve(false);
    });
  }

  override onClose(): void {
    this.closed = true;
    this.cancel?.();
    this.contentEl.empty();
  }

  done(link: string, expiresAt: string | null, missing: number): void {
    const c = this.contentEl;
    c.empty();
    c.createEl('p', { text: t(this.isUpdate ? 'webPage.updated' : 'webPage.ready') });
    c.createEl('pre', { text: link, cls: 'vault-collab-code' });
    c.createEl('p', {
      text: expiresAt ? t('webPage.until', { time: new Date(expiresAt).toLocaleString() }) : t('webPage.forever'),
      cls: 'setting-item-description',
    });
    if (missing > 0) c.createEl('p', { text: tn('webPage.missing', missing), cls: 'mod-warning' });
    new Setting(c)
      .addButton((b) => copyButton(b, t('button.copyLink'), () => link))
      .addButton(button(t('button.done'), () => this.close(), 'main'));
  }

  fail(message: string): void {
    const c = this.contentEl;
    c.empty();
    c.createEl('p', { text: message, cls: 'mod-warning' });
    new Setting(c).addButton(button(t('button.done'), () => this.close()));
  }
}
