import { SNAPSHOT_DAYS } from '@vault-collab/shared';
import { type App, Modal, Setting } from 'obsidian';
import { t, tn } from '../../i18n/index.ts';
import { copyButton, SCOPE } from './form.ts';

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

/** docs/design/web-pages.md, How it works. */
export class WebPageModal extends Modal implements WebPageDialog {
  private readonly name: string;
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
    plainHttp: boolean,
    run: (days: number | null, dialog: WebPageDialog) => Promise<void>,
  ) {
    super(app);
    this.modalEl.addClass(SCOPE);
    this.name = name;
    this.plainHttp = plainHttp;
    this.run = run;
  }

  override onOpen(): void {
    this.titleEl.setText(t('webPage.title'));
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
    new Setting(c).addButton((b) =>
      b
        .setButtonText(t('webPage.create'))
        .setCta()
        .onClick(() => {
          this.contentEl.empty();
          this.statusEl = this.contentEl.createEl('p');
          void this.run(this.days, this);
        }),
    );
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
      row
        .addButton((b) => b.setButtonText(t('button.notNow')).onClick(() => this.close()))
        .addButton((b) =>
          b
            .setButtonText(t('webPage.continue'))
            .setCta()
            .onClick(() => {
              this.cancel = null;
              c.empty();
              this.statusEl = c.createEl('p');
              resolve(true);
            }),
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
    c.createEl('p', { text: t('webPage.ready') });
    c.createEl('pre', { text: link, cls: 'vault-collab-code' });
    c.createEl('p', {
      text: expiresAt ? t('webPage.until', { time: new Date(expiresAt).toLocaleString() }) : t('webPage.forever'),
      cls: 'setting-item-description',
    });
    if (missing > 0) c.createEl('p', { text: tn('webPage.missing', missing), cls: 'mod-warning' });
    new Setting(c)
      .addButton((b) => copyButton(b, t('button.copyLink'), () => link))
      .addButton((b) =>
        b
          .setButtonText(t('button.done'))
          .setCta()
          .onClick(() => this.close()),
      );
  }

  fail(message: string): void {
    const c = this.contentEl;
    c.empty();
    c.createEl('p', { text: message, cls: 'mod-warning' });
    new Setting(c).addButton((b) => b.setButtonText(t('button.done')).onClick(() => this.close()));
  }
}
