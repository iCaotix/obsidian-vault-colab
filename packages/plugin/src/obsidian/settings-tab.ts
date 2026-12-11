import { Notice, type Plugin, PluginSettingTab, Setting } from 'obsidian';
import { stateText, t } from '../i18n/index.ts';
import { sharedWithYouText } from '../shares.ts';
import { ignoreProblems } from '../sync/ignore.ts';
import type { AccountCommands } from './account.ts';
import { type Core, message } from './core.ts';
import type { RepoCommands } from './repo.ts';
import type { ShareCommands } from './sharing.ts';

// The plugin's settings tab: the account and this device's settings, then,
// logged in, the user's devices, this vault, its repo, the folders shared
// with the user, and invites for the admin.

const USER_GUIDE_URL = 'https://github.com/iCaotix/obsidian-vault-colab/blob/main/docs/user-guide.md';

export interface SettingsTabParts {
  account: AccountCommands;
  repos: RepoCommands;
  shares: ShareCommands;
  /** Automatic sync's delay before it sends local changes, changed. */
  setSendDelay(seconds: number): void;
  /** What a device is called when its name is left empty. */
  defaultDeviceName: string;
}

export class VaultColabSettingTab extends PluginSettingTab {
  private readonly core: Core;
  private readonly parts: SettingsTabParts;

  constructor(plugin: Plugin, core: Core, parts: SettingsTabParts) {
    super(core.app, plugin);
    this.core = core;
    this.parts = parts;
  }

  override display(): void {
    const { containerEl } = this;
    containerEl.empty();
    const s = this.core.settings;
    const vault = this.core.currentVault();

    new Setting(containerEl)
      .setName(t('settings.account'))
      .setDesc(s.token ? t('settings.loggedInAs', { url: s.serviceUrl, user: s.username }) : t('settings.notLoggedIn'))
      .addButton((b) =>
        s.token
          ? b.setButtonText(t('command.logOut')).onClick(async () => {
              await this.parts.account.logOut();
              this.display();
            })
          : b
              .setButtonText(t('command.logIn'))
              .setCta()
              .onClick(async () => {
                await this.parts.account.logIn();
                this.display();
              }),
      );

    new Setting(containerEl)
      .setName(t('settings.guide'))
      .setDesc(t('settings.guideDesc'))
      .addButton((b) => b.setButtonText(t('settings.openGuide')).onClick(() => window.open(USER_GUIDE_URL)));

    new Setting(containerEl)
      .setName(t('settings.deviceName'))
      .setDesc(t('settings.deviceNameDesc'))
      .addText((field) =>
        field.setValue(s.deviceName).onChange(async (v) => {
          s.deviceName = v.trim() || this.parts.defaultDeviceName;
          await this.core.saveSettings();
        }),
      );

    new Setting(containerEl)
      .setName(t('settings.autoSync'))
      .setDesc(t('settings.autoSyncDesc'))
      .addToggle((field) =>
        field.setValue(s.autoSync).onChange(async (v) => {
          s.autoSync = v;
          await this.core.saveSettings();
        }),
      );

    new Setting(containerEl)
      .setName(t('settings.delay'))
      .setDesc(t('settings.delayDesc'))
      .addText((field) => {
        field.inputEl.type = 'number';
        field.inputEl.min = '1';
        field.inputEl.max = '600';
        field.setValue(String(s.sendDelaySeconds)).onChange(async (v) => {
          const seconds = Number(v);
          if (!Number.isFinite(seconds) || seconds < 1 || seconds > 600) return;
          s.sendDelaySeconds = seconds;
          this.parts.setSendDelay(seconds);
          await this.core.saveSettings();
        });
      });

    new Setting(containerEl)
      .setName(t('settings.maxFile'))
      .setDesc(t('settings.maxFileDesc'))
      .addText((field) => {
        field.inputEl.type = 'number';
        field.inputEl.min = '1';
        field.setPlaceholder(t('settings.maxFilePlaceholder'));
        field.setValue(s.maxFileMib === null ? '' : String(s.maxFileMib)).onChange(async (v) => {
          const mib = v.trim() === '' ? null : Number(v);
          if (mib !== null && (!Number.isFinite(mib) || mib <= 0)) return;
          s.maxFileMib = mib;
          await this.core.saveSettings();
        });
      });

    new Setting(containerEl)
      .setName(t('settings.askMessage'))
      .setDesc(t('settings.askMessageDesc'))
      .addToggle((field) =>
        field.setValue(s.askSaveMessage).onChange(async (v) => {
          s.askSaveMessage = v;
          await this.core.saveSettings();
        }),
      );

    new Setting(containerEl)
      .setName(t('settings.live'))
      .setDesc(t('settings.liveDesc'))
      .addToggle((field) =>
        field.setValue(s.live).onChange(async (v) => {
          s.live = v;
          await this.core.saveSettings();
        }),
      );

    const ignore = new Setting(containerEl)
      .setName(t('settings.ignored'))
      .setDesc(t('settings.ignoredDesc'))
      .addTextArea((field) => {
        field.setValue(this.core.ignoreText).onChange(async (v) => {
          s.ignore = v;
          await this.core.saveSettings();
          problems.setText(ignoreProblems(v).join('\n'));
        });
        field.inputEl.rows = 6;
        field.inputEl.cols = 40;
      })
      .addExtraButton((b) =>
        b
          .setIcon('reset')
          .setTooltip(t('settings.restoreDefault'))
          .onClick(async () => {
            s.ignore = null;
            await this.core.saveSettings();
            this.display();
          }),
      );
    const problems = ignore.descEl.createDiv({
      cls: 'mod-warning',
      text: ignoreProblems(this.core.ignoreText).join('\n'),
    });

    if (!s.token) return;

    new Setting(containerEl)
      .setName(t('settings.devices'))
      .setDesc(t('settings.devicesDesc'))
      .addButton((b) => b.setButtonText(t('button.show')).onClick(() => void this.parts.account.manageSessions()));

    new Setting(containerEl)
      .setName(t('settings.thisVault'))
      .setDesc(vault ? vault.name : t('settings.notChosen'))
      .addButton((b) =>
        b.setButtonText(t('button.choose')).onClick(async () => {
          await this.parts.account.chooseVault();
          this.display();
        }),
      );

    const root = vault?.mounts.find((m) => m.kind === 'root');
    const repo = this.core.me?.repos.find((r) => r.id === root?.repo_id);
    const pending = this.parts.repos.managedRepo();
    const repoRow = new Setting(containerEl)
      .setName(t('settings.repo'))
      .setDesc(repo ? t('settings.repoValue', { url: repo.url, state: stateText(repo.state) }) : t('settings.noRepo'));
    if (pending) {
      repoRow.addButton((b) =>
        b.setButtonText(t('button.manage')).onClick(async () => {
          await this.parts.repos.manageRepo();
          this.display();
        }),
      );
    }
    repoRow.addButton((b) =>
      b.setButtonText(t(repo ? 'button.connectAnother' : 'button.connect')).onClick(async () => {
        await this.parts.repos.connectRepo();
        this.display();
      }),
    );
    // A repo connected but never verified is not the vault's root yet; offer to finish it.
    if (pending && pending.state !== 'ok') {
      const setting = new Setting(containerEl)
        .setName(t('settings.verifyRepo'))
        .setDesc(t('settings.verifyRepoDesc', { url: pending.url, state: stateText(pending.state) }));
      if (pending.public_key) {
        setting.addButton((b) =>
          b.setButtonText(t('button.copyDeployKey')).onClick(() => navigator.clipboard.writeText(pending.public_key!)),
        );
      }
      setting.addButton((b) =>
        b
          .setButtonText(t('button.verify'))
          .setCta()
          .onClick(async () => {
            try {
              if (root) {
                if (await this.parts.repos.verifyRepo(pending.id)) new Notice(t('settings.verified'));
              } else {
                await this.parts.repos.verifyAndAttach(pending.id);
              }
            } catch (e) {
              new Notice(t('settings.verifyFailed', { error: message(e) }), 10_000);
            }
            this.display();
          }),
      );
    }

    new Setting(containerEl)
      .setName(t('settings.sharedWithYou'))
      .setDesc(sharedWithYouText(vault))
      .addButton((b) => b.setButtonText(t('button.add')).onClick(() => void this.parts.shares.acceptShares()));

    if (this.core.me?.user.is_admin) {
      new Setting(containerEl)
        .setName(t('settings.invites'))
        .setDesc(t('settings.invitesDesc'))
        .addButton((b) =>
          b.setButtonText(t('button.createInvite')).onClick(() => void this.parts.account.createInvite()),
        );
    }
  }
}
