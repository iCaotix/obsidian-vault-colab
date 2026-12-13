import { parseSetupLink, type VaultInfo } from '@vault-colab/shared';
import { Notice } from 'obsidian';
import type { ApiClient } from '../api.ts';
import { t } from '../i18n/index.ts';
import { lockedVault, sameService } from '../synced-vault.ts';
import { type Core, message } from './core.ts';
import type { EventSockets } from './events.ts';
import { AddDeviceModal } from './modals/add-device.ts';
import { confirm } from './modals/confirm.ts';
import { InviteModal } from './modals/invite.ts';
import { LoginModal } from './modals/login.ts';
import { SessionsModal } from './modals/sessions.ts';
import { VaultPickerModal } from './modals/vault-picker.ts';
import type { RepoCommands } from './repo.ts';
import type { StatusBar } from './status-bar.ts';

// The account on this device (design doc: Accounts). This includes the login
// with a password, an invite or a setup link, and the logout. It also includes
// the selection of the vault, the devices of the user, and invites for the
// admin.

export interface AccountParts {
  status: StatusBar;
  events: EventSockets;
  repos: RepoCommands;
  /** Starts automatic sync immediately, because the user selected a vault. */
  syncSoon(): void;
  /**
   * A client of a service, for a login that can be unsuccessful. The session of
   * this device stays until a login is successful.
   */
  connect(url: string, token: string | null): ApiClient;
  /** Removes the data of the last syncs from the state of the plugin, before a different vault syncs here. */
  forgetSynced(): Promise<void>;
}

export class AccountCommands {
  private readonly core: Core;
  private readonly parts: AccountParts;

  constructor(core: Core, parts: AccountParts) {
    this.core = core;
    this.parts = parts;
  }

  async logIn(): Promise<void> {
    const input = await new LoginModal(this.core.app, this.core.settings.serviceUrl, this.core.settings.username).ask();
    if (!input) return;
    if (input.setup) {
      const link = parseSetupLink(input.setup);
      if (!link) new Notice(t('setup.badLink'), 10_000);
      else await this.useSetupCode(link.service ?? input.serviceUrl, link.code);
      return;
    }
    const there = this.parts.connect(input.serviceUrl, null);
    try {
      const service = await there.service();
      // An invite makes a new account. The vault that synced here cannot belong to it.
      if (input.invite && this.core.settings.syncedVault) throw this.otherAccount();
      this.checkService(there, service);
      if (input.invite) {
        await there.register({
          invite: input.invite,
          username: input.username,
          password: input.password,
          author_name: input.authorName || input.username,
        });
      }
      const { token, user } = await there.login(input.username, input.password, this.core.settings.deviceName);
      there.token = token;
      await this.checkUser(there, user.username, t('vault.otherAccount', this.syncedAccount()));
      await this.startSession(there, service, user.username);
      await this.settleVault(null, user.username);
    } catch (e) {
      new Notice(t(input.invite ? 'login.failedCreate' : 'login.failed', { error: message(e) }), 10_000);
    }
    this.parts.status.render();
  }

  /** The account of the vault that this Obsidian vault syncs, for a notice. */
  private syncedAccount(): { user: string; url: string } {
    const synced = this.core.settings.syncedVault;
    return { user: synced?.username ?? '', url: synced?.url ?? '' };
  }

  private otherAccount = () => new Error(t('vault.otherAccount', this.syncedAccount()));

  /**
   * This check is before the login, to prevent the use of a one-time code or an
   * invite. A different service does not have the vault that syncs here.
   */
  private checkService(there: ApiClient, service: string | null): void {
    const synced = this.core.settings.syncedVault;
    if (synced && !sameService(synced, { service, url: there.baseUrl })) throw this.otherAccount();
  }

  /**
   * The vaults of a different user never sync here. The new session ends again,
   * and the device keeps its previous session.
   */
  private async checkUser(there: ApiClient, username: string, refusal: string): Promise<void> {
    const synced = this.core.settings.syncedVault;
    if (!synced || synced.username === username) return;
    await there.logout().catch(() => {});
    throw new Error(refusal);
  }

  /** Use the new session at `there`. It replaces the last session, and its events start. */
  private async startSession(there: ApiClient, service: string | null, username: string): Promise<void> {
    const { core } = this;
    // The previous session ends at its service. The sessions at peers that came
    // from it also end. If the device does not have a token any more, the token
    // must not stay valid for the remaining part of its 90 days.
    const replaced = { url: core.settings.serviceUrl, token: core.settings.token };
    const { token, baseUrl } = there;
    this.parts.events.stopRemote();
    await core.services.logout().catch(() => {});
    if (replaced.token && replaced.token !== token) {
      await this.parts
        .connect(replaced.url, replaced.token)
        .logout()
        .catch(() => {});
    }
    Object.assign(core.api, { baseUrl, token });
    Object.assign(core.settings, { serviceUrl: baseUrl, service, username, token });
    await core.saveSettings();
    this.parts.events.restart();
  }

  /**
   * Obsidian opened a setup link (design doc: Accounts, setup links). It
   * replaces the current login of this device only if the user agrees.
   */
  async setupFromLink(service: string | undefined, code: string | undefined): Promise<void> {
    const link = code ? parseSetupLink(code) : null;
    if (!service || !link) {
      new Notice(t('setup.badLink'), 10_000);
      return;
    }
    if (this.core.settings.token) {
      const text = t('setup.replaceLogin', { user: this.core.settings.username, url: this.core.settings.serviceUrl });
      if (!(await confirm(this.core.app, text, t('setup.logIn')))) return;
    }
    await this.useSetupCode(service, link.code);
  }

  /** Log this device in with a setup code. Use the vault that the link gives, or ask the user for one. */
  private async useSetupCode(serviceUrl: string, code: string): Promise<void> {
    const there = this.parts.connect(serviceUrl, null);
    try {
      const service = await there.service();
      this.checkService(there, service);
      const { token, user, vault_id } = await there.setup(code, this.core.settings.deviceName);
      there.token = token;
      await this.checkUser(there, user.username, t('setup.otherAccount', this.syncedAccount()));
      await this.startSession(there, service, user.username);
      await this.settleVault(vault_id, user.username);
    } catch (e) {
      new Notice(t('setup.failed', { error: message(e) }), 10_000);
    }
    this.parts.status.render();
  }

  async createInvite(): Promise<void> {
    const me = await this.core.refreshMe();
    if (!me) {
      new Notice(t('need.login'));
      return;
    }
    if (!me.user.is_admin) {
      new Notice(t('invite.adminOnly'));
      return;
    }
    try {
      const invite = await this.core.api.createInvite();
      await new InviteModal(this.core.app, invite.token, invite.expires_at).ask();
    } catch (e) {
      new Notice(t('invite.failed', { error: message(e) }));
    }
  }

  /**
   * Design doc: Accounts, setup links. A QR code that logs a different device
   * of this user in, and gives it this vault. A person who has the code can log
   * in with it.
   */
  async addDevice(): Promise<void> {
    const me = await this.core.refreshMe();
    if (!me) {
      new Notice(t('need.login'));
      return;
    }
    try {
      const link = await this.core.api.ownSetupLink(this.core.currentVault()?.id ?? null);
      await new AddDeviceModal(this.core.app, link).ask();
    } catch (e) {
      new Notice(t('addDevice.failed', { error: message(e) }), 10_000);
    }
  }

  /**
   * Design doc: sessions. Shows a list of the devices of this user and ends a
   * session, for example that of a lost phone.
   */
  async manageSessions(): Promise<void> {
    if (!this.core.settings.token) {
      new Notice(t('need.login'));
      return;
    }
    try {
      const choice = await new SessionsModal(this.core.app, await this.core.api.sessions()).ask();
      if (!choice) return;
      if (choice.current) {
        await this.logOut();
        return;
      }
      await this.core.api.endSession(choice.id);
      new Notice(t('sessions.ended', { device: choice.device_name }));
    } catch (e) {
      new Notice(t('sessions.failed', { error: message(e) }));
    }
  }

  async logOut(): Promise<void> {
    try {
      // The sessions at peer services end first, because they came from this session.
      await this.core.services.logout();
      if (this.core.settings.token) await this.core.api.logout();
    } catch {
      // the device deletes the session in all conditions
    }
    await this.core.forgetSession();
  }

  /**
   * This runs after a login. The vault that synced here before continues to
   * sync. If there is none, use the vault of the setup link, or ask the user.
   */
  private async settleVault(wanted: number | null, user: string): Promise<void> {
    const me = await this.core.refreshMe();
    if (!me) return;
    const locked = lockedVault(this.core.settings.syncedVault, me.vaults);
    const vault = locked ?? me.vaults.find((v) => v.id === wanted);
    if (!vault) {
      await this.chooseVault();
      return;
    }
    await this.takeVault(vault);
    new Notice(t('setup.done', { user, vault: vault.name }));
    if (wanted !== null && wanted !== vault.id) new Notice(t('setup.otherVault', { vault: vault.name }), 20_000);
    await this.vaultChosen();
  }

  async chooseVault(): Promise<void> {
    const me = await this.core.refreshMe();
    if (!me || this.refuseAnother(me.vaults)) return;
    const choice = await new VaultPickerModal(this.core.app, me.vaults, this.core.app.vault.getName()).ask();
    // The previous vault can do its first sync while the dialog is open.
    if (!choice || this.refuseAnother(me.vaults)) return;
    await this.takeVault('id' in choice ? choice : await this.core.api.createVault(choice.create));
    await this.vaultChosen();
  }

  /** Returns true and shows a notice if this Obsidian vault synced a vault that still exists. */
  private refuseAnother(vaults: VaultInfo[]): boolean {
    const locked = lockedVault(this.core.settings.syncedVault, vaults);
    if (locked) new Notice(t('vault.locked', { vault: locked.name }), 20_000);
    return locked !== null;
  }

  /**
   * Use this vault from now on. First, remove the data of a different vault,
   * for example of a deleted vault. Without this step, the sync compares the
   * files of the new vault with that data.
   */
  private async takeVault({ id }: { id: number }): Promise<void> {
    const { settings } = this.core;
    if (settings.syncedVault && settings.syncedVault.id !== id) {
      await this.parts.forgetSynced();
      settings.syncedVault = null;
    }
    if (settings.vaultId !== id) Object.assign(settings, { vaultId: id, pendingRenames: [], liveBases: {} });
    await this.core.saveSettings();
  }

  /** This runs after the selection of a vault. If the vault has no repo, offer to connect one. Then sync. */
  private async vaultChosen(): Promise<void> {
    const vault = (await this.core.refreshMe())?.vaults.find((v) => v.id === this.core.settings.vaultId);
    if (vault && !vault.mounts.some((m) => m.kind === 'root')) {
      const ok = await confirm(this.core.app, t('vault.noRepo'), t('vault.connectRepo'));
      if (ok) await this.parts.repos.connectRepo();
    }
    // The user selected a vault. Its first sync does not wait for a timer.
    this.parts.syncSoon();
  }
}
