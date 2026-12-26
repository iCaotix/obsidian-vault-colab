import type { OwnedShareInfo, OwnSnapshotInfo } from '@vault-collab/shared';
import {
  type App,
  Notice,
  type Plugin,
  PluginSettingTab,
  type Setting,
  type SettingDefinitionItem,
  type SettingGroupItem,
} from 'obsidian';
import { sizeText, stateText, t } from '../i18n/index.ts';
import type { Settings } from '../settings.ts';
import { type IncomingShare, rootMount, sharedPath } from '../shares.ts';
import { ignoreProblems } from '../sync/ignore.ts';
import { lockedVault } from '../synced-vault.ts';
import type { AccountCommands } from './account.ts';
import { type Core, message } from './core.ts';
import { button, copyButton, SCOPE, stacked } from './modals/form.ts';
import { shareControls } from './modals/share.ts';
import type { RepoCommands } from './repo.ts';
import type { ShareCommands } from './sharing.ts';
import type { WebPageCommands } from './web-pages.ts';

// The settings tab, in the form that the settings search of Obsidian can index.
// update() makes Obsidian ask for the definitions again. It runs after an action
// here, and when the data that they show changed.

const USER_GUIDE_URL = 'https://github.com/iCaotix/obsidian-vault-collab/blob/main/docs/user-guide.md';

/** The settings of the simple controls, for getControlValue and setControlValue. */
type ControlKey = 'deviceName' | 'autoSync' | 'sendDelaySeconds' | 'maxDeletions' | 'askSaveMessage' | 'live';

export interface SettingsTabParts {
  account: AccountCommands;
  repos: RepoCommands;
  shares: ShareCommands;
  webPages: WebPageCommands;
  setSendDelay(seconds: number): void;
  defaultDeviceName: string;
}

export class VaultCollabSettingTab extends PluginSettingTab {
  private readonly core: Core;
  private readonly parts: SettingsTabParts;
  /** The value of summary() when Obsidian last asked for the definitions. */
  private shown = '';
  /** True from the first definitions on the screen until hide(). */
  private open = false;

  constructor(plugin: Plugin, core: Core, parts: SettingsTabParts) {
    super(core.app, plugin);
    this.containerEl.addClass(SCOPE);
    this.core = core;
    this.parts = parts;
    // Obsidian can keep the definitions until update(), also when the tab opens
    // again. The tab draws again only if the data that it shows changed. Thus a
    // sync does not remove the focus from a field while the user types in it.
    const refresh = () => {
      if (this.summary() !== this.shown) this.update();
    };
    core.onMe(refresh);
    core.onForget(refresh);
  }

  /** The data of the session and of the last /me answer that the definitions show. */
  private summary(): string {
    const s = this.core.settings;
    const vault = this.core.currentVault();
    const root = rootMount(vault);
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
      this.core.me?.snapshots,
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
      case 'maxDeletions': {
        const n = Number(value);
        if (Number.isInteger(n) && n >= 0) s.maxDeletions = n;
        break;
      }
      case 'autoSync':
      case 'askSaveMessage':
      case 'live':
        s[key as 'autoSync' | 'askSaveMessage' | 'live'] = value === true;
        break;
    }
    await this.core.saveSettings();
  }

  override hide(): void {
    this.open = false;
    super.hide();
  }

  override getSettingDefinitions(): SettingDefinitionItem<ControlKey>[] {
    const s = this.core.settings;
    // The tab opens. Other devices possibly changed the web pages, the shares or
    // the repos. The new /me answer draws the tab again if its data changed.
    if (this.containerEl.isConnected && !this.open) {
      this.open = true;
      if (s.token) void this.core.refreshMe();
    }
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
            .addButton(button(t('command.addDevice'), () => this.parts.account.addDevice()))
            .addButton(button(t('button.show'), () => this.parts.account.manageSessions())),
      },
      {
        name: t('settings.invites'),
        desc: t('settings.invitesDesc'),
        visible: () => loggedIn() && this.core.me?.user.is_admin === true,
        render: (row) => void row.addButton(button(t('button.createInvite'), () => this.parts.account.createInvite())),
      },
      {
        name: t('settings.guide'),
        desc: t('settings.guideDesc'),
        render: (row) => void row.addButton(button(t('settings.openGuide'), () => window.open(USER_GUIDE_URL))),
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
        type: 'list',
        heading: t('settings.webPages'),
        visible: loggedIn,
        emptyState: t('settings.webPagesNone'),
        items: this.parts.webPages.pages().map((page) => ({
          name: page.share?.title ?? t('webPages.otherDevice'),
          desc: webPageText(page, this.otherVault(page)),
          render: (setting) => this.webPage(setting, page),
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
            name: t('settings.maxDeletions'),
            desc: t('settings.maxDeletionsDesc'),
            control: { type: 'number', key: 'maxDeletions', min: 0, max: 100_000, step: 1, defaultValue: 20 },
          },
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

  /** An empty value means the maximum of the service. A number control cannot be empty. */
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

  /** Null restores the default list. */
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

  private vaultItems(): SettingGroupItem<ControlKey>[] {
    const vault = this.core.currentVault();
    const root = rootMount(vault);
    const repo = this.core.me?.repos.find((r) => r.id === root?.repo_id);
    const pending = this.parts.repos.managedRepo();
    const locked = lockedVault(this.core.settings.syncedVault, this.core.me?.vaults ?? []);
    return [
      {
        name: t('settings.thisVault'),
        desc: locked ? t('vault.locked', { vault: locked.name }) : vault ? vault.name : t('settings.notChosen'),
        render: (row) => {
          if (locked) return;
          row.addButton(
            button(t('button.choose'), async () => {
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
            row.addButton(
              button(t('button.manage'), async () => {
                await this.parts.repos.manageRepo();
                this.update();
              }),
            );
          }
          row.addButton(
            button(t(repo ? 'button.connectAnother' : 'button.connect'), async () => {
              await this.parts.repos.connectRepo();
              this.update();
            }),
          );
        },
      },
      // A connected repo that was never verified is not the root of the vault.
      {
        name: t('settings.verifyRepo'),
        desc: pending ? t('settings.verifyRepoDesc', { url: pending.url, state: stateText(pending.state) }) : '',
        visible: pending !== null && pending.state !== 'ok',
        render: (row) => {
          if (!pending) return;
          if (pending.public_key) {
            const key = pending.public_key;
            row.addButton((b) => copyButton(b, t('button.copyDeployKey'), () => key));
          }
          row.addButton((b) =>
            b
              .setButtonText(t('button.verify'))
              .setCta()
              .onClick(async () => {
                b.setDisabled(true).setButtonText(t('button.verifying'));
                try {
                  if (root) {
                    if (await this.parts.repos.verifyRepo(pending.id)) new Notice(t('settings.verified'));
                  } else {
                    await this.parts.repos.verifyAndAttach(pending.id);
                  }
                } catch (e) {
                  new Notice(t('settings.verifyFailed', { error: message(e) }), 10_000);
                }
                b.setDisabled(false).setButtonText(t('button.verify'));
                this.update();
              }),
          );
        },
      },
    ];
  }

  /** For a folder in the repo of a different vault, the row also shows the repo, because the paths can be the same. */
  private sharedByYou(row: Setting, share: OwnedShareInfo): void {
    shareControls(row, share, this.parts.shares);
    const root = rootMount(this.core.currentVault());
    const repo = this.core.me?.repos.find((r) => r.id === share.repo_id);
    if (repo && repo.id !== root?.repo_id)
      row.setDesc(t('settings.repoValue', { url: repo.url, state: stateText(share.state) }));
  }

  private webPage(row: Setting, page: OwnSnapshotInfo): void {
    const { webPages } = this.parts;
    row.settingEl.addClass('vault-collab-list-row');
    const link = webPages.link(page);
    if (link) row.addButton((b) => copyButton(b, t('button.copyLink'), () => link));
    if (webPages.canUpdate(page)) row.addButton(button(t('webPages.update'), () => webPages.update(page)));
    row.addButton(button(t('webPages.delete'), () => webPages.delete(page), 'delete'));
  }

  /** The name of the vault that the page comes from, if it is not the vault here. */
  private otherVault({ share }: OwnSnapshotInfo): string | null {
    if (!share || share.vault_id === this.core.settings.vaultId) return null;
    return this.core.me?.vaults.find((v) => v.id === share.vault_id)?.name ?? null;
  }

  private sharedWithYou(row: Setting, share: IncomingShare): void {
    row.settingEl.addClass('vault-collab-list-row');
    if (share.folder === null && this.core.currentVault())
      row.addButton(button(t('accept.add'), () => this.parts.shares.acceptShares(share)));
    row.addButton(button(t('shares.leave'), () => this.parts.shares.leave(share), 'delete'));
  }
}

function webPageText(page: OwnSnapshotInfo, vault: string | null): string {
  const parts = [
    t('webPages.made', { size: sizeText(page.size_bytes), time: new Date(page.created_at).toLocaleString() }),
  ];
  if (page.updated_at) parts.push(t('webPages.updated', { time: new Date(page.updated_at).toLocaleString() }));
  parts.push(
    page.expires_at ? t('webPages.until', { time: new Date(page.expires_at).toLocaleString() }) : t('webPages.forever'),
  );
  if (vault) parts.push(t('webPages.otherVault', { vault }));
  const text = parts.join(', ');
  return page.share ? text : `${text}. ${t('webPages.noKey')}`;
}

const folderText = (s: IncomingShare) =>
  s.folder === null ? t('shares.notInVault') : t('shares.inVault', { folder: s.folder });

/**
 * The types of Obsidian do not include the settings window, but plugins usually
 * open it with this method. If the method does not exist, there is no effect.
 */
export function openSettings(app: App, pluginId: string): void {
  const { setting } = app as App & { setting?: { open(): void; openTabById(id: string): void } };
  setting?.open();
  setting?.openTabById(pluginId);
}
