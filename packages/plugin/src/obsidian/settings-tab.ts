import type { OwnedShareInfo } from '@vault-colab/shared';
import {
  type App,
  Notice,
  type Plugin,
  PluginSettingTab,
  type Setting,
  type SettingDefinitionItem,
  type SettingGroupItem,
} from 'obsidian';
import { stateText, t } from '../i18n/index.ts';
import type { Settings } from '../settings.ts';
import { type IncomingShare, sharedPath } from '../shares.ts';
import { ignoreProblems } from '../sync/ignore.ts';
import { lockedVault } from '../synced-vault.ts';
import type { AccountCommands } from './account.ts';
import { type Core, message } from './core.ts';
import { SCOPE, stacked } from './modals/form.ts';
import { shareControls } from './modals/share.ts';
import type { RepoCommands } from './repo.ts';
import type { ShareCommands } from './sharing.ts';

// The plugin's settings tab, declared as Obsidian's settings search indexes
// it: the account, and logged in, the user's devices, invites for the admin,
// this vault and its repo, the folders the user shares, and those shared with
// them; then this device's settings. update() has Obsidian ask for the
// definitions again: after an action here, and when what they show changed.

const USER_GUIDE_URL = 'https://github.com/iCaotix/obsidian-vault-colab/blob/main/docs/user-guide.md';

/** The settings the tab's plain controls change, through getControlValue and setControlValue. */
type ControlKey = 'deviceName' | 'autoSync' | 'sendDelaySeconds' | 'askSaveMessage' | 'live';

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
  /** summary() when Obsidian last asked for the definitions. */
  private shown = '';

  constructor(plugin: Plugin, core: Core, parts: SettingsTabParts) {
    super(core.app, plugin);
    this.containerEl.addClass(SCOPE);
    this.core = core;
    this.parts = parts;
    // Obsidian before 1.16 asks for the definitions only when the tab is added
    // and on update(), not each time it opens; and an open tab shows a /me
    // answer only on update(). Only a change it shows redraws it, so a sync
    // never takes the focus from a field being typed in.
    const refresh = () => {
      if (this.summary() !== this.shown) this.update();
    };
    core.onMe(refresh);
    core.onForget(refresh);
  }

  /** What the definitions show of the session and the last /me answer. */
  private summary(): string {
    const s = this.core.settings;
    const vault = this.core.currentVault();
    const root = vault?.mounts.find((m) => m.kind === 'root');
    const repo = this.core.me?.repos.find((r) => r.id === root?.repo_id);
    const pending = this.parts.repos.managedRepo();
    return JSON.stringify([
      s.token !== null,
      s.serviceUrl,
      s.username,
      this.core.me?.user.is_admin,
      vault?.name,
      s.syncedVault?.id,
      root?.id,
      repo?.url,
      repo?.state,
      pending && [pending.id, pending.url, pending.state, pending.public_key],
      this.core.me?.shares_owned,
      this.parts.shares.incoming(),
    ]);
  }

  override getControlValue(key: string): unknown {
    return this.core.settings[key as keyof Settings];
  }

  override async setControlValue(key: string, value: unknown): Promise<void> {
    const s = this.core.settings;
    switch (key as ControlKey) {
      case 'deviceName':
        s.deviceName = String(value).trim() || this.parts.defaultDeviceName;
        break;
      case 'sendDelaySeconds':
        s.sendDelaySeconds = Number(value);
        this.parts.setSendDelay(s.sendDelaySeconds);
        break;
      case 'autoSync':
      case 'askSaveMessage':
      case 'live':
        s[key as 'autoSync' | 'askSaveMessage' | 'live'] = value === true;
        break;
    }
    await this.core.saveSettings();
  }

  override getSettingDefinitions(): SettingDefinitionItem<ControlKey>[] {
    const s = this.core.settings;
    this.shown = this.summary();
    const loggedIn = () => s.token !== null;
    return [
      {
        name: t('settings.account'),
        desc: s.token ? t('settings.loggedInAs', { url: s.serviceUrl, user: s.username }) : t('settings.notLoggedIn'),
        render: (row) =>
          void row.addButton((b) =>
            s.token
              ? b.setButtonText(t('command.logOut')).onClick(async () => {
                  await this.parts.account.logOut();
                  this.update();
                })
              : b
                  .setButtonText(t('command.logIn'))
                  .setCta()
                  .onClick(async () => {
                    await this.parts.account.logIn();
                    this.update();
                  }),
          ),
      },
      {
        name: t('settings.devices'),
        desc: t('settings.devicesDesc'),
        visible: loggedIn,
        render: (row) =>
          void row
            .addButton((b) =>
              b.setButtonText(t('command.addDevice')).onClick(() => void this.parts.account.addDevice()),
            )
            .addButton((b) =>
              b.setButtonText(t('button.show')).onClick(() => void this.parts.account.manageSessions()),
            ),
      },
      {
        name: t('settings.invites'),
        desc: t('settings.invitesDesc'),
        visible: () => loggedIn() && this.core.me?.user.is_admin === true,
        render: (row) =>
          void row.addButton((b) =>
            b.setButtonText(t('button.createInvite')).onClick(() => void this.parts.account.createInvite()),
          ),
      },
      {
        name: t('settings.guide'),
        desc: t('settings.guideDesc'),
        render: (row) =>
          void row.addButton((b) =>
            b.setButtonText(t('settings.openGuide')).onClick(() => window.open(USER_GUIDE_URL)),
          ),
      },
      { type: 'group', heading: t('settings.groupVault'), visible: loggedIn, items: this.vaultItems() },
      {
        type: 'list',
        heading: t('settings.sharedByYou'),
        visible: loggedIn,
        emptyState: t('settings.sharedByYouNone'),
        items: (this.core.me?.shares_owned ?? [])
          .filter((s) => s.state !== 'revoked')
          .map((s) => ({
            name: t('shares.with', { path: sharedPath(s), recipient: s.recipient }),
            render: (row) => this.sharedByYou(row, s),
          })),
      },
      {
        type: 'list',
        heading: t('settings.sharedWithYou'),
        visible: loggedIn,
        emptyState: t('settings.sharedWithYouNone'),
        items: this.parts.shares.incoming().map((s) => ({
          name: t('accept.from', { folder: s.folder_name, owner: s.shared_by }),
          desc: t('shares.modeState', {
            mode: t(s.mode === 'rw' ? 'access.canEdit' : 'access.readOnly'),
            state: s.state === 'broken' ? stateText(s.state) : folderText(s),
          }),
          render: (row) => this.sharedWithYou(row, s),
        })),
      },
      {
        type: 'group',
        heading: t('settings.groupDevice'),
        items: [
          {
            name: t('settings.deviceName'),
            desc: t('settings.deviceNameDesc'),
            control: { type: 'text', key: 'deviceName' },
          },
          {
            name: t('settings.autoSync'),
            desc: t('settings.autoSyncDesc'),
            control: { type: 'toggle', key: 'autoSync' },
          },
          {
            name: t('settings.delay'),
            desc: t('settings.delayDesc'),
            control: { type: 'number', key: 'sendDelaySeconds', min: 1, max: 600, step: 1, defaultValue: 2 },
          },
          { name: t('settings.maxFile'), desc: t('settings.maxFileDesc'), render: (row) => this.maxFile(row) },
          {
            name: t('settings.askMessage'),
            desc: t('settings.askMessageDesc'),
            control: { type: 'toggle', key: 'askSaveMessage' },
          },
          { name: t('settings.live'), desc: t('settings.liveDesc'), control: { type: 'toggle', key: 'live' } },
          { name: t('settings.ignored'), desc: t('settings.ignoredDesc'), render: (row) => this.ignoreList(row) },
        ],
      },
    ];
  }

  /** Empty for the service's maximum, which a number control can't be. */
  private maxFile(row: Setting): void {
    const s = this.core.settings;
    row.addText((field) => {
      field.inputEl.type = 'number';
      field.inputEl.min = '1';
      field.setPlaceholder(t('settings.maxFilePlaceholder'));
      field.setValue(s.maxFileMib === null ? '' : String(s.maxFileMib)).onChange(async (v) => {
        const mib = v.trim() === '' ? null : Number(v);
        const valid = mib === null || (Number.isFinite(mib) && mib > 0);
        row.setErrorMessage(valid ? null : t('settings.maxFileInvalid'));
        if (!valid) return;
        s.maxFileMib = mib;
        await this.core.saveSettings();
      });
    });
  }

  /** Saved as typed, its problems shown below it; null brings back the default list. */
  private ignoreList(row: Setting): void {
    const s = this.core.settings;
    stacked(row);
    const problems = () => row.setErrorMessage(ignoreProblems(this.core.ignoreText).join('\n'));
    row
      .addTextArea((field) => {
        field.setValue(this.core.ignoreText).onChange(async (v) => {
          s.ignore = v;
          await this.core.saveSettings();
          problems();
        });
        field.inputEl.rows = 6;
      })
      .addExtraButton((b) =>
        b
          .setIcon('reset')
          .setTooltip(t('settings.restoreDefault'))
          .onClick(async () => {
            s.ignore = null;
            await this.core.saveSettings();
            this.update();
          }),
      );
    problems();
  }

  /** This vault, and its repo (and a connected one still to verify). */
  private vaultItems(): SettingGroupItem<ControlKey>[] {
    const vault = this.core.currentVault();
    const root = vault?.mounts.find((m) => m.kind === 'root');
    const repo = this.core.me?.repos.find((r) => r.id === root?.repo_id);
    const pending = this.parts.repos.managedRepo();
    const locked = lockedVault(this.core.settings.syncedVault, this.core.me?.vaults ?? []);
    return [
      {
        name: t('settings.thisVault'),
        desc: locked ? t('vault.locked', { vault: locked.name }) : vault ? vault.name : t('settings.notChosen'),
        render: (row) => {
          if (locked) return;
          row.addButton((b) =>
            b.setButtonText(t('button.choose')).onClick(async () => {
              await this.parts.account.chooseVault();
              this.update();
            }),
          );
        },
      },
      {
        name: t('settings.repo'),
        desc: repo ? t('settings.repoValue', { url: repo.url, state: stateText(repo.state) }) : t('settings.noRepo'),
        render: (row) => {
          if (pending) {
            row.addButton((b) =>
              b.setButtonText(t('button.manage')).onClick(async () => {
                await this.parts.repos.manageRepo();
                this.update();
              }),
            );
          }
          row.addButton((b) =>
            b.setButtonText(t(repo ? 'button.connectAnother' : 'button.connect')).onClick(async () => {
              await this.parts.repos.connectRepo();
              this.update();
            }),
          );
        },
      },
      // A repo connected but never verified is not the vault's root yet; offer to finish it.
      {
        name: t('settings.verifyRepo'),
        desc: pending ? t('settings.verifyRepoDesc', { url: pending.url, state: stateText(pending.state) }) : '',
        visible: pending !== null && pending.state !== 'ok',
        render: (row) => {
          if (!pending) return;
          if (pending.public_key) {
            row.addButton((b) =>
              b
                .setButtonText(t('button.copyDeployKey'))
                .onClick(() => navigator.clipboard.writeText(pending.public_key!)),
            );
          }
          row.addButton((b) =>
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
                this.update();
              }),
          );
        },
      },
    ];
  }

  /** A folder the user shares; one of another vault's repo names the repo, since paths may be alike. */
  private sharedByYou(row: Setting, share: OwnedShareInfo): void {
    shareControls(row, share, this.parts.shares);
    const root = this.core.currentVault()?.mounts.find((m) => m.kind === 'root');
    const repo = this.core.me?.repos.find((r) => r.id === share.repo_id);
    if (repo && repo.id !== root?.repo_id)
      row.setDesc(t('settings.repoValue', { url: repo.url, state: stateText(share.state) }));
  }

  private sharedWithYou(row: Setting, share: IncomingShare): void {
    row.settingEl.addClass('vault-colab-person');
    if (share.folder === null && this.core.currentVault())
      row.addButton((b) => b.setButtonText(t('accept.add')).onClick(() => void this.parts.shares.acceptShares(share)));
    row.addButton((b) =>
      b
        .setButtonText(t('shares.leave'))
        .setDestructive()
        .onClick(() => void this.parts.shares.leave(share)),
    );
  }
}

/** Where this vault has a folder shared with the user. */
const folderText = (s: IncomingShare) =>
  s.folder === null ? t('shares.notInVault') : t('shares.inVault', { folder: s.folder });

/**
 * Open the settings window at a plugin's tab. Obsidian's types leave the
 * window out, though plugins have long opened it this way; without it nothing
 * happens.
 */
export function openSettings(app: App, pluginId: string): void {
  const { setting } = app as App & { setting?: { open(): void; openTabById(id: string): void } };
  setting?.open();
  setting?.openTabById(pluginId);
}
