import type { OwnedShareInfo, Recipient, ShareMode } from '@vault-colab/shared';
import { AbstractInputSuggest, type App, Modal, Setting } from 'obsidian';
import { stateText, t } from '../../i18n/index.ts';
import { suggestRecipients } from '../../shares.ts';
import { SCOPE } from './form.ts';

/** Suggests recipients for a folder while the user types. */
class RecipientSuggest extends AbstractInputSuggest<Recipient> {
  private readonly find: (query: string) => Recipient[];

  constructor(app: App, input: HTMLInputElement, find: (query: string) => Recipient[]) {
    super(app, input);
    this.find = find;
    this.onSelect((person) => {
      this.setValue(person.address);
      this.close();
    });
  }

  protected override getSuggestions(query: string): Recipient[] {
    return this.find(query);
  }

  override renderSuggestion(person: Recipient, el: HTMLElement): void {
    el.addClass('mod-complex');
    const content = el.createDiv('suggestion-content');
    content.createDiv({ cls: 'suggestion-title', text: person.address });
    if (person.author_name.toLowerCase() !== person.address.toLowerCase())
      content.createDiv({ cls: 'suggestion-note', text: person.author_name });
  }
}

export interface SharingActions {
  /** Returns false after an error. A notice then shows the error. */
  setMode(share: OwnedShareInfo, mode: ShareMode): Promise<boolean>;
  /** Asks first. Returns false if the user cancels it, or after an error. */
  stop(shares: OwnedShareInfo[]): Promise<boolean>;
}

/**
 * One recipient of a folder, in the share dialog and in the settings. The
 * controls change the access of the recipient or stop the share.
 */
export function shareControls(row: Setting, share: OwnedShareInfo, actions: SharingActions, done?: () => void): void {
  row.settingEl.addClass('vault-colab-person');
  row
    .setDesc(stateText(share.state))
    .addDropdown((d) =>
      d
        .addOption('rw', t('access.canEdit'))
        .addOption('ro', t('access.readOnly'))
        .setValue(share.mode)
        .onChange(async (v) => {
          if (!(await actions.setMode(share, v as ShareMode))) d.setValue(share.mode);
        }),
    )
    .addButton((b) =>
      b
        .setButtonText(t('shares.stop'))
        .setDestructive()
        .onClick(async () => {
          if (await actions.stop([share])) done?.();
        }),
    );
}

export interface ShareDialogParts extends SharingActions {
  /** The current recipients of the folder. */
  shares(): OwnedShareInfo[];
  /**
   * The users of this service and those of its peers. Each list comes when it
   * is available. The dialog also operates without them.
   */
  people: Promise<Recipient[]>[];
  /** Null when the folder is shared, or the reason why it is not. */
  share(recipient: string, mode: ShareMode): Promise<string | null>;
}

/** Share a folder: the current recipients, and a field for one more person. */
export class ShareModal extends Modal {
  private readonly folder: string;
  private readonly parts: ShareDialogParts;
  private people: Recipient[] = [];
  /** The rows of the current recipients, with their headings. */
  private current: Setting[] = [];

  constructor(app: App, folder: string, parts: ShareDialogParts) {
    super(app);
    this.modalEl.addClass(SCOPE);
    this.folder = folder;
    this.parts = parts;
  }

  override onOpen(): void {
    this.titleEl.setText(t('shareDialog.title', { folder: this.folder }));
    let mode: ShareMode = 'rw';
    let input: HTMLInputElement | null = null;
    const recipient = new Setting(this.contentEl)
      .setName(t('shareDialog.recipient'))
      .setDesc(t('shareDialog.recipientDesc'))
      .addText((field) => {
        input = field.inputEl;
        field.onChange(() => recipient.setErrorMessage(null));
        new RecipientSuggest(this.app, field.inputEl, (query) =>
          suggestRecipients(
            this.people,
            query,
            this.parts.shares().map((s) => s.recipient),
          ),
        );
      });
    this.showCurrent(recipient.settingEl);
    for (const answer of this.parts.people) {
      void answer.then((people) => {
        this.people = [...this.people, ...people];
        // The user typed, or the field got the focus, before the answer came. Ask for suggestions again.
        if (input && input.ownerDocument.activeElement === input) input.dispatchEvent(new Event('input'));
      });
    }
    new Setting(this.contentEl).setName(t('shareDialog.access')).addDropdown((d) =>
      d
        .addOption('rw', t('access.canEdit'))
        .addOption('ro', t('access.readOnly'))
        .setValue(mode)
        .onChange((v) => {
          mode = v as ShareMode;
        }),
    );
    new Setting(this.contentEl).addButton((b) =>
      b
        .setButtonText(t('shareDialog.share'))
        .setCta()
        .onClick(async () => {
          const name = input?.value.trim() ?? '';
          if (!name) {
            recipient.setErrorMessage(t('shareDialog.needRecipient'));
            return;
          }
          b.setDisabled(true);
          const problem = await this.parts.share(name, mode);
          b.setDisabled(false);
          if (problem === null) this.close();
          else recipient.setErrorMessage(problem);
        }),
    );
  }

  /**
   * The rows go above the row `before`, directly in the dialog. An empty box
   * there is also the first row for the styles.
   */
  private showCurrent(before: HTMLElement): void {
    for (const row of this.current) row.settingEl.remove();
    const shares = this.parts.shares();
    this.current = [];
    const add = (name: string) => {
      const row = new Setting(this.contentEl).setName(name);
      this.contentEl.insertBefore(row.settingEl, before);
      this.current.push(row);
      return row;
    };
    if (shares.length === 0) return;
    add(t('shareDialog.sharedWith')).setHeading();
    for (const share of shares) shareControls(add(share.recipient), share, this.parts, () => this.showCurrent(before));
    add(t('shareDialog.addPerson')).setHeading();
  }

  override onClose(): void {
    this.contentEl.empty();
  }
}
