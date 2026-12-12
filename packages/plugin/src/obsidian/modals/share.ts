import type { OwnedShareInfo, Recipient, ShareMode } from '@vault-colab/shared';
import { AbstractInputSuggest, type App, Modal, Setting } from 'obsidian';
import { stateText, t } from '../../i18n/index.ts';
import { suggestRecipients } from '../../shares.ts';

/** Whom a folder can be shared with, suggested as the recipient is typed. */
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
  /** False when it failed, which a notice then said. */
  setMode(share: OwnedShareInfo, mode: ShareMode): Promise<boolean>;
  /** Asks first; false when declined or failed. */
  stop(shares: OwnedShareInfo[]): Promise<boolean>;
}

/** One person a folder is shared with, in the share dialog and the settings: their access, and the end of it. */
export function shareControls(row: Setting, share: OwnedShareInfo, actions: SharingActions, done?: () => void): void {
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
  /** Whom the folder is shared with now. */
  shares(): OwnedShareInfo[];
  /** This service's users, and its peers'; each answers when it can, and the dialog works without. */
  people: Promise<Recipient[]>[];
  /** Null once it is shared, or why it is not. */
  share(recipient: string, mode: ShareMode): Promise<string | null>;
}

/** Share a folder: who has it already, and a field for one more person. */
export class ShareModal extends Modal {
  private readonly folder: string;
  private readonly parts: ShareDialogParts;
  private people: Recipient[] = [];

  constructor(app: App, folder: string, parts: ShareDialogParts) {
    super(app);
    this.folder = folder;
    this.parts = parts;
  }

  override onOpen(): void {
    this.titleEl.setText(t('shareDialog.title', { folder: this.folder }));
    const current = this.contentEl.createDiv();
    this.showCurrent(current);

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
    for (const answer of this.parts.people) {
      void answer.then((people) => {
        this.people = [...this.people, ...people];
        // Typed or focused before the answer came: ask for suggestions again.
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

  private showCurrent(el: HTMLElement): void {
    el.empty();
    const shares = this.parts.shares();
    if (shares.length === 0) return;
    el.createEl('h4', { text: t('shareDialog.sharedWith') });
    for (const share of shares) {
      shareControls(new Setting(el).setName(share.recipient), share, this.parts, () => this.showCurrent(el));
    }
    el.createEl('h4', { text: t('shareDialog.addPerson') });
  }

  override onClose(): void {
    this.contentEl.empty();
  }
}
