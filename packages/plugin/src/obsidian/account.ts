import { parseSetupLink } from '@vault-colab/shared';
import { Notice } from 'obsidian';
import { ApiClient } from '../api.ts';
import { t } from '../i18n/index.ts';
import { obsidianTransport } from './adapters.ts';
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

// The account on this device (design doc: Accounts): logging in with a
// password, an invite or a setup link, which vault this one is, the user's
// devices, invites for the admin, and logging out.

export interface AccountParts {
  status: StatusBar;
  events: EventSockets;
  repos: RepoCommands;
  /** Automatic sync, to run at once: a vault was chosen. */
  syncSoon(): void;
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
    this.core.api.baseUrl = input.serviceUrl.replace(/\/+$/, '');
    this.core.api.token = null;
    try {
      if (input.invite) {
        await this.core.api.register({
          invite: input.invite,
          username: input.username,
          password: input.password,
          author_name: input.authorName || input.username,
        });
      }
      const { token, user } = await this.core.api.login(input.username, input.password, this.core.settings.deviceName);
      await this.startSession(token, user.username);
      await this.chooseVault();
    } catch (e) {
      new Notice(t(input.invite ? 'login.failedCreate' : 'login.failed', { error: message(e) }), 10_000);
    }
    this.parts.status.render();
  }

  /** A session just made at `this.core.api.baseUrl`: it replaces the last one, and its events start. */
  private async startSession(token: string, username: string): Promise<void> {
    // The session this one replaces ends at its service, and so do the
    // sessions at peers that came from it: a token the device forgot must
    // not stay valid for the rest of its 90 days.
    const replaced = { url: this.core.settings.serviceUrl, token: this.core.settings.token };
    this.core.api.token = token;
    this.parts.events.stopRemote();
    await this.core.services.logout().catch(() => {});
    if (replaced.token && replaced.token !== token) {
      await new ApiClient(replaced.url, replaced.token, obsidianTransport).logout().catch(() => {});
    }
    Object.assign(this.core.settings, { serviceUrl: this.core.api.baseUrl, username, token });
    await this.core.saveSettings();
    this.parts.events.restart();
  }

  /**
   * A setup link opened in Obsidian (design doc: Accounts, setup links). It
   * replaces a login this device has only when the user says so.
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

  /** Log this device in with a setup code, and take the vault the link names, or ask for one. */
  private async useSetupCode(serviceUrl: string, code: string): Promise<void> {
    const before = { url: this.core.api.baseUrl, token: this.core.api.token };
    this.core.api.baseUrl = serviceUrl.replace(/\/+$/, '');
    this.core.api.token = null;
    try {
      const { token, user, vault_id } = await this.core.api.setup(code, this.core.settings.deviceName);
      await this.startSession(token, user.username);
      const vault =
        vault_id === null ? undefined : (await this.core.refreshMe())?.vaults.find((v) => v.id === vault_id);
      if (vault) {
        this.core.settings.vaultId = vault.id;
        await this.core.saveSettings();
        new Notice(t('setup.done', { user: user.username, vault: vault.name }));
        await this.vaultChosen();
      } else await this.chooseVault();
    } catch (e) {
      // The link did not work: the login this device had stays.
      if (this.core.settings.token === before.token) Object.assign(this.core.api, before);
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
   * Design doc: Accounts, setup links. A QR code that logs another device of
   * this user's in, like a magic link, and takes this vault there.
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

  /** Design doc: sessions. Lists this user's devices and ends one, e.g. a lost phone's. */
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
      // Sessions at peer services first: they came from this one.
      await this.core.services.logout();
      if (this.core.settings.token) await this.core.api.logout();
    } catch {
      // the session is forgotten locally either way
    }
    await this.core.forgetSession();
  }

  async chooseVault(): Promise<void> {
    const me = await this.core.refreshMe();
    if (!me) return;
    const choice = await new VaultPickerModal(this.core.app, me.vaults, this.core.app.vault.getName()).ask();
    if (!choice) return;
    this.core.settings.vaultId = 'id' in choice ? choice.id : (await this.core.api.createVault(choice.create)).id;
    await this.core.saveSettings();
    await this.vaultChosen();
  }

  /** After a vault was chosen: offer to connect a repo when it has none, and sync. */
  private async vaultChosen(): Promise<void> {
    const vault = (await this.core.refreshMe())?.vaults.find((v) => v.id === this.core.settings.vaultId);
    if (vault && !vault.mounts.some((m) => m.kind === 'root')) {
      const ok = await confirm(this.core.app, t('vault.noRepo'), t('vault.connectRepo'));
      if (ok) await this.parts.repos.connectRepo();
    }
    // A vault chosen: its first sync need not wait for a timer.
    this.parts.syncSoon();
  }
}
