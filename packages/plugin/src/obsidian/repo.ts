import type { RepoInfo } from '@vault-colab/shared';
import { Notice } from 'obsidian';
import { type ApiClient, ApiError } from '../api.ts';
import { t } from '../i18n/index.ts';
import { autosaveNotice, idleMinutes, managedRepo, sizeStepBytes } from '../repos.ts';
import { type Core, message } from './core.ts';
import { confirm } from './modals/confirm.ts';
import { ConnectRepoModal } from './modals/connect-repo.ts';
import { DeployKeyModal } from './modals/deploy-key.ts';
import { ManageRepoModal } from './modals/manage-repo.ts';

// The repo of this vault (design doc: Connecting a repo, Co-owners, and "Repo
// moves to another host"). This code connects and verifies the repo, and makes
// the changes that its owners do from the plugin.

export class RepoCommands {
  private readonly core: Core;
  /** Starts automatic sync immediately, after a repo is connected or its ignore list changed. */
  private readonly syncSoon: () => void;

  constructor(core: Core, syncSoon: () => void) {
    this.core = core;
    this.syncSoon = syncSoon;
  }

  async connectRepo(): Promise<void> {
    if (!this.core.requireVault()) return;
    const input = await new ConnectRepoModal(this.core.app).ask();
    if (!input) return;
    try {
      const body: Parameters<ApiClient['createRepo']>[0] = {
        url: input.url,
        branch: input.branch,
        auth_kind: input.authKind,
      };
      if (input.authKind === 'https') Object.assign(body, { username: input.username, token: input.token });
      const repo = await this.core.api.createRepo(body);
      if (repo.public_key && !(await new DeployKeyModal(this.core.app, repo.public_key).ask())) {
        await this.core.refreshMe();
        new Notice(t('repo.notVerified'));
        return;
      }
      await this.verifyAndAttach(repo.id);
    } catch (e) {
      new Notice(t('repo.connectFailed', { error: message(e) }), 10_000);
    }
  }

  /**
   * Verify a repo. If its history does not contain the last commit that the
   * service saw, ask the user before you accept it. This occurs, for example,
   * after a move to a different host (design doc: Repo moves to another host).
   * Returns false if the owner does not accept it.
   */
  async verifyRepo(repoId: number): Promise<boolean> {
    try {
      await this.core.api.verifyRepo(repoId);
      return true;
    } catch (e) {
      if (!(e instanceof ApiError && e.code === 'history_mismatch')) throw e;
      const ok = await confirm(this.core.app, t('repo.historyMismatch', { error: e.message }), t('repo.takeAsIs'), {
        destructive: true,
      });
      if (!ok) {
        new Notice(t('repo.staysUnverified'), 10_000);
        await this.core.refreshMe();
        return false;
      }
      await this.core.api.verifyRepo(repoId, true);
      return true;
    }
  }

  /** The repo of this vault, or the last repo that is connected but not verified. */
  managedRepo(): RepoInfo | null {
    return managedRepo(this.core.currentVault(), this.core.me?.repos ?? []);
  }

  /** Design doc: Co-owners, and "Repo moves to another host". */
  async manageRepo(): Promise<void> {
    if (!this.core.requireVault() || !(await this.core.refreshMe())) return;
    const repo = this.managedRepo();
    if (!repo) {
      new Notice(t('repo.none'));
      return;
    }
    const action = await new ManageRepoModal(this.core.app, repo, this.core.me!.user.username).ask();
    if (!action) return;
    try {
      switch (action.kind) {
        case 'move': {
          const { kind: _, ...move } = action;
          const moved = await this.core.api.updateRepo(repo.id, move);
          // An SSH repo keeps its deploy key. The owner adds the same key on the new host.
          if (moved.public_key && !(await new DeployKeyModal(this.core.app, moved.public_key).ask())) break;
          if (await this.verifyRepo(repo.id)) new Notice(t('repo.movedVerified'));
          break;
        }
        case 'rotate-key': {
          const ok = await confirm(this.core.app, t('repo.rotateConfirm'), t('repo.rotate'), { destructive: true });
          if (!ok) return;
          const rotated = await this.core.api.updateRepo(repo.id, { rotate_key: true });
          if (rotated.public_key && (await new DeployKeyModal(this.core.app, rotated.public_key).ask())) {
            if (await this.verifyRepo(repo.id)) new Notice(t('repo.newKeyWorks'));
          }
          break;
        }
        case 'token':
          await this.core.api.updateRepo(repo.id, { username: action.username, token: action.token });
          if (await this.verifyRepo(repo.id)) new Notice(t('repo.newTokenWorks'));
          break;
        case 'size-step': {
          const step = sizeStepBytes(action.gib);
          const updated = await this.core.api.updateRepo(repo.id, { size_alert_step: step });
          this.core.settings.sizeWarned[repo.id] = Math.floor((updated.size_bytes ?? 0) / step);
          await this.core.saveSettings();
          new Notice(t('repo.sizeStep', { gib: action.gib }));
          break;
        }
        case 'autosave': {
          const minutes = idleMinutes(action.hours);
          await this.core.api.updateRepo(repo.id, {
            autosave: action.mode,
            ...(action.mode === 'idle' ? { autosave_idle_minutes: minutes } : {}),
          });
          new Notice(autosaveNotice(action.mode, minutes));
          break;
        }
        case 'ignore': {
          await this.core.api.updateRepo(repo.id, { ignore: action.text });
          new Notice(t('repo.ignoreSaved'));
          this.syncSoon();
          break;
        }
        case 'add-owner': {
          // Design doc: Co-owners. The full rights include the plugins that this vault runs.
          const ok = await confirm(
            this.core.app,
            t('owner.addConfirm', { user: action.username }),
            t('owner.add', { user: action.username }),
          );
          if (!ok) return;
          await this.core.api.addOwner(repo.id, action.username);
          new Notice(t('owner.added', { user: action.username }));
          break;
        }
        case 'remove-owner': {
          const self = action.username === this.core.me!.user.username;
          const ok = await confirm(
            this.core.app,
            self ? t('owner.removeSelf') : t('owner.removeOther', { user: action.username }),
            t('button.remove'),
            { destructive: true },
          );
          if (!ok) return;
          await this.core.api.removeOwner(repo.id, action.username);
          new Notice(t('owner.removed', { user: action.username }));
          break;
        }
        case 'disconnect': {
          const ok = await confirm(
            this.core.app,
            t('repo.disconnectConfirm', { url: repo.url }),
            t('button.disconnect'),
            { destructive: true },
          );
          if (!ok) return;
          await this.core.api.deleteRepo(repo.id);
          new Notice(t('repo.disconnected'));
          break;
        }
      }
    } catch (e) {
      const hint = e instanceof ApiError && e.code === 'repo_shared' ? t('repo.sharedHint') : '';
      new Notice(t('repo.changeFailed', { error: message(e), hint }), 10_000);
    }
    await this.core.refreshMe();
  }

  /** Verify a repo and make it the root of this vault (design doc: Connecting a repo, steps 4 and 5). */
  async verifyAndAttach(repoId: number): Promise<void> {
    if (!(await this.verifyRepo(repoId))) return;
    await this.core.api.setRoot(this.core.settings.vaultId!, repoId);
    await this.core.refreshMe();
    new Notice(this.core.settings.autoSync ? t('repo.connectedAuto') : t('repo.connectedManual'));
    this.syncSoon();
  }
}
