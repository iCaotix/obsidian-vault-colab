import type { OwnedShareInfo, ShareMode } from '@vault-colab/shared';
import { type App, Setting } from 'obsidian';
import { stateText, t } from '../../i18n/index.ts';
import type { OfferedItem } from './accept-shares.ts';
import { FormModal } from './form.ts';

export type ShareAction =
  | { kind: 'stop'; shareId: number }
  | { kind: 'mode'; shareId: number; mode: ShareMode }
  | { kind: 'leave'; shareId: number; remote?: boolean };

/** Folders this user shares, and folders shared with them. */
export class ManageSharesModal extends FormModal<ShareAction> {
  private readonly owned: OwnedShareInfo[];
  private readonly offered: OfferedItem[];

  constructor(app: App, owned: OwnedShareInfo[], offered: OfferedItem[]) {
    super(app);
    this.owned = owned;
    this.offered = offered;
  }

  override onOpen(): void {
    this.titleEl.setText(t('shares.title'));
    this.contentEl.createEl('h4', { text: t('shares.byYou') });
    if (this.owned.length === 0) this.contentEl.createEl('p', { text: t('shares.none') });
    for (const s of this.owned) {
      const other: ShareMode = s.mode === 'rw' ? 'ro' : 'rw';
      new Setting(this.contentEl)
        .setName(t('shares.with', { path: s.path, recipient: s.recipient }))
        .setDesc(
          t('shares.modeState', {
            mode: t(s.mode === 'rw' ? 'access.canEdit' : 'access.readOnly'),
            state: stateText(s.state),
          }),
        )
        .addButton((b) =>
          b
            .setButtonText(t(other === 'ro' ? 'shares.makeReadOnly' : 'shares.allowEditing'))
            .onClick(() => this.finish({ kind: 'mode', shareId: s.id, mode: other })),
        )
        .addButton((b) =>
          b
            .setButtonText(t('shares.stop'))
            .setDestructive()
            .onClick(() => this.finish({ kind: 'stop', shareId: s.id })),
        );
    }
    this.contentEl.createEl('h4', { text: t('shares.withYou') });
    if (this.offered.length === 0) this.contentEl.createEl('p', { text: t('shares.none') });
    for (const s of this.offered) {
      new Setting(this.contentEl)
        .setName(t('accept.from', { folder: s.folder_name, owner: s.shared_by }))
        .setDesc(
          t('shares.modeState', {
            mode: t(s.mode === 'rw' ? 'access.canEdit' : 'access.readOnly'),
            state: stateText(s.state),
          }),
        )
        .addButton((b) =>
          b
            .setButtonText(t('shares.leave'))
            .setDestructive()
            .onClick(() => this.finish({ kind: 'leave', shareId: s.id, remote: s.remote === true })),
        );
    }
  }
}
