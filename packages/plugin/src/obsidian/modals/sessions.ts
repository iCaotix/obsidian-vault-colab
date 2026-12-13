import type { SessionInfo } from '@vault-colab/shared';
import { type App, Setting } from 'obsidian';
import { t } from '../../i18n/index.ts';
import { FormModal } from './form.ts';

/** The devices on which the user is logged in. The user selects one to end its session. */
export class SessionsModal extends FormModal<SessionInfo> {
  private readonly sessions: SessionInfo[];

  constructor(app: App, sessions: SessionInfo[]) {
    super(app);
    this.sessions = sessions;
  }

  override onOpen(): void {
    this.titleEl.setText(t('sessionsDialog.title'));
    for (const s of this.sessions) {
      const used = new Date(s.last_used_at).toLocaleString();
      new Setting(this.contentEl)
        .setName(s.current ? t('sessionsDialog.thisDevice', { device: s.device_name }) : s.device_name)
        .setDesc(t('sessionsDialog.used', { used, created: new Date(s.created_at).toLocaleDateString() }))
        .addButton((b) =>
          b
            .setButtonText(t(s.current ? 'command.logOut' : 'button.end'))
            .setDestructive()
            .onClick(() => this.finish(s)),
        );
    }
  }
}
