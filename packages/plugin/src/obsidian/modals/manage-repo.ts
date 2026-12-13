import { type AutosaveMode, ignoreProblems, type RepoInfo } from '@vault-colab/shared';
import { type App, Setting } from 'obsidian';
import { sizeText, stateText, t } from '../../i18n/index.ts';
import { FormModal, stacked } from './form.ts';

export type RepoAction =
  /**
   * If an HTTPS repo moves to a different host, it must have its new username
   * and token. If not, the service rejects the move.
   */
  | { kind: 'move'; url: string; branch: string; username?: string; token?: string }
  | { kind: 'rotate-key' }
  | { kind: 'token'; username: string; token: string }
  | { kind: 'size-step'; gib: number }
  | { kind: 'autosave'; mode: AutosaveMode; hours: number }
  | { kind: 'ignore'; text: string }
  | { kind: 'add-owner'; username: string }
  | { kind: 'remove-owner'; username: string }
  | { kind: 'disconnect' };

/** The settings of one repo: its location, its credential and its owners (design doc: Co-owners). */
export class ManageRepoModal extends FormModal<RepoAction> {
  private readonly repo: RepoInfo;
  private readonly me: string;

  constructor(app: App, repo: RepoInfo, me: string) {
    super(app);
    this.repo = repo;
    this.me = me;
  }

  override onOpen(): void {
    const r = this.repo;
    this.titleEl.setText(t('repoDialog.title'));
    const size = r.size_bytes === null ? t('repoDialog.notMeasured') : sizeText(r.size_bytes);
    this.contentEl.createEl('p', {
      text: t('repoDialog.summary', { url: r.url, branch: r.branch, state: stateText(r.state), size }),
    });
    if (r.state_detail) this.contentEl.createEl('p', { text: r.state_detail, cls: 'mod-warning' });

    let url = r.url;
    let branch = r.branch;
    // Only for HTTPS: the Token fields below. They are also necessary for a move to a different host.
    let username = '';
    let token = '';
    const location = stacked(new Setting(this.contentEl))
      .setName(t('repoDialog.location'))
      .setDesc(r.auth_kind === 'https' ? t('repoDialog.locationHttps') : t('repoDialog.locationDesc'))
      .addText((field) => {
        field.inputEl.addClass('vault-colab-wide');
        field.setValue(url).onChange((v) => (url = v.trim()));
      })
      .addText((field) => field.setValue(branch).onChange((v) => (branch = v.trim())))
      .addButton((b) =>
        b.setButtonText(t('repoDialog.move')).onClick(() => {
          location.setErrorMessage(url && branch ? null : t('repoDialog.needUrlAndBranch'));
          if (!url || !branch || (url === r.url && branch === r.branch)) return;
          const credential = r.auth_kind === 'https' && username && token ? { username, token } : {};
          this.finish({ kind: 'move', url, branch, ...credential });
        }),
      );

    if (r.auth_kind === 'ssh') {
      new Setting(this.contentEl)
        .setName(t('repoDialog.deployKey'))
        .setDesc(t('repoDialog.deployKeyDesc'))
        .addButton((b) =>
          b.setButtonText(t('button.copy')).onClick(() => navigator.clipboard.writeText(r.public_key ?? '')),
        )
        .addButton((b) => b.setButtonText(t('repoDialog.newKey')).onClick(() => this.finish({ kind: 'rotate-key' })));
    } else if (r.auth_kind === 'https') {
      const credential = stacked(new Setting(this.contentEl))
        .setName(t('repoDialog.token'))
        .setDesc(t('repoDialog.tokenDesc'))
        .addText((field) =>
          field.setPlaceholder(t('repoDialog.usernamePlaceholder')).onChange((v) => (username = v.trim())),
        )
        .addText((field) => {
          field.inputEl.type = 'password';
          field.setPlaceholder(t('repoDialog.tokenPlaceholder')).onChange((v) => (token = v.trim()));
        })
        .addButton((b) =>
          b.setButtonText(t('repoDialog.replace')).onClick(() => {
            credential.setErrorMessage(username && token ? null : t('repoDialog.needUsernameAndToken'));
            if (username && token) this.finish({ kind: 'token', username, token });
          }),
        );
    }

    // TODO: Settings, "When unsaved changes are saved by themselves".
    let mode: AutosaveMode = r.autosave;
    let hours = r.autosave_idle_minutes / 60;
    const auto = stacked(new Setting(this.contentEl))
      .setName(t('repoDialog.autosave'))
      .setDesc(t('repoDialog.autosaveDesc'));
    let hoursField: { inputEl: HTMLInputElement } | null = null;
    auto
      .addDropdown((d) =>
        d
          .addOptions({
            night: t('repoDialog.everyNight'),
            idle: t('repoDialog.afterQuiet'),
            off: t('repoDialog.never'),
          })
          .setValue(mode)
          .onChange((v) => {
            mode = v as AutosaveMode;
            hoursField?.inputEl.toggle(mode === 'idle');
            auto.setErrorMessage(null);
          }),
      )
      .addText((field) => {
        hoursField = field;
        field.inputEl.type = 'number';
        field.inputEl.step = '0.5';
        field.inputEl.min = '0.5';
        field.inputEl.title = t('repoDialog.hours');
        field.inputEl.toggle(mode === 'idle');
        field.setValue(String(hours)).onChange((v) => (hours = Number(v)));
      })
      .addButton((b) =>
        b.setButtonText(t('command.save')).onClick(() => {
          const valid = mode !== 'idle' || hours > 0;
          auto.setErrorMessage(valid ? null : t('repoDialog.needHours'));
          if (valid) this.finish({ kind: 'autosave', mode, hours });
        }),
      );

    // TODO: Settings, "An ignore list for the whole repo".
    let text = r.ignore;
    const ignore = stacked(new Setting(this.contentEl))
      .setName(t('repoDialog.ignore'))
      .setDesc(t('repoDialog.ignoreDesc'))
      .addTextArea((field) => {
        field.setPlaceholder('.trash/\n*.tmp');
        field.inputEl.rows = 4;
        field.setValue(text).onChange((v) => {
          text = v;
          ignore.setErrorMessage(ignoreProblems(v).join('\n'));
        });
      })
      .addButton((b) => b.setButtonText(t('command.save')).onClick(() => this.finish({ kind: 'ignore', text })));
    ignore.setErrorMessage(ignoreProblems(text).join('\n'));

    let gib = r.size_alert_step / 1024 ** 3;
    const sizeAlert = new Setting(this.contentEl)
      .setName(t('repoDialog.sizeAlert'))
      .setDesc(t('repoDialog.sizeAlertDesc'))
      .addText((field) => {
        field.inputEl.type = 'number';
        field.setValue(String(gib)).onChange((v) => (gib = Number(v)));
      })
      .addButton((b) =>
        b.setButtonText(t('command.save')).onClick(() => {
          sizeAlert.setErrorMessage(gib > 0 ? null : t('repoDialog.needSize'));
          if (gib > 0) this.finish({ kind: 'size-step', gib });
        }),
      );

    new Setting(this.contentEl).setName(t('repoDialog.owners')).setHeading();
    for (const owner of r.owners) {
      const s = new Setting(this.contentEl).setName(owner === this.me ? t('repoDialog.you', { owner }) : owner);
      if (r.owners.length > 1) {
        s.addButton((b) =>
          b
            .setButtonText(t('button.remove'))
            .setDestructive()
            .onClick(() => this.finish({ kind: 'remove-owner', username: owner })),
        );
      }
    }
    let newOwner = '';
    new Setting(this.contentEl)
      .setName(t('repoDialog.addOwner'))
      .setDesc(t('repoDialog.addOwnerDesc'))
      .addText((field) =>
        field.setPlaceholder(t('repoDialog.usernamePlaceholder')).onChange((v) => (newOwner = v.trim())),
      )
      .addButton((b) =>
        b.setButtonText(t('button.add')).onClick(() => {
          if (newOwner) this.finish({ kind: 'add-owner', username: newOwner });
        }),
      );

    new Setting(this.contentEl)
      .setName(t('repoDialog.disconnect'))
      .setDesc(t('repoDialog.disconnectDesc'))
      .addButton((b) =>
        b
          .setButtonText(t('button.disconnect'))
          .setDestructive()
          .onClick(() => this.finish({ kind: 'disconnect' })),
      );
  }
}
