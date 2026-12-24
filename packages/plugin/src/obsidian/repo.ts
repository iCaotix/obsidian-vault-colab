import { gitignorePatterns, type RepoInfo, type VerifiedRepoInfo } from '@vault-collab/shared';
import { Notice } from 'obsidian';
import type { ApiClient } from '../api.ts';
import { ApiError } from '../api-error.ts';
import { t } from '../i18n/index.ts';
import { autosaveNotice, idleMinutes, managedRepo, sizeStepBytes } from '../repos.ts';
import { type Core, message } from './core.ts';
import { deployKeyDialog } from './modals/code.ts';
import { confirm } from './modals/confirm.ts';
import { ConnectRepoModal } from './modals/connect-repo.ts';
import { GitignoreModal } from './modals/gitignore.ts';
import { ManageRepoModal } from './modals/manage-repo.ts';

// The repo of this vault (docs/design/accounts.md, Connecting a repo).

export class RepoCommands {
  private readonly core: Core;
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
      if (repo.public_key && !(await deployKeyDialog(this.core.app, repo.public_key).ask())) {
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
   * If the history does not contain the last commit that the service saw, ask
   * the user before you accept it (docs/design/sync.md, Rules for edge cases,
   * "Repo moves to another host"). Returns null if the owner does not accept
   * it.
   */
  async verifyRepo(repoId: number): Promise<VerifiedRepoInfo | null> {
    try {
      return await this.core.api.verifyRepo(repoId);
    } catch (e) {
      if (!(e instanceof ApiError && e.code === 'history_mismatch')) throw e;
      const ok = await confirm(this.core.app, t('repo.historyMismatch', { error: e.message }), t('repo.takeAsIs'), {
        destructive: true,
      });
      if (!ok) {
        new Notice(t('repo.staysUnverified'), 10_000);
        await this.core.refreshMe();
        return null;
      }
      return await this.core.api.verifyRepo(repoId, true);
    }
  }

  managedRepo(): RepoInfo | null {
    return managedRepo(this.core.currentVault(), this.core.me?.repos ?? []);
  }

  async manageRepo(): Promise<void> {
    if (!this.core.requireVault() || !(await this.core.requireMe())) return;
    const repo = this.managedRepo();
    if (!repo) {
      new Notice(t('repo.none'));
      return;
    }
    const action = await new ManageRepoModal(this.core.app, repo, this.core.me!.user.username).ask();
    if (!action) return;
    const sure = (text: string, button: string) => confirm(this.core.app, text, button, { destructive: true });
    try {
      switch (action.kind) {
        case 'move': {
          const { kind: _, ...move } = action;
          const moved = await this.core.api.updateRepo(repo.id, move);
          // An SSH repo keeps its deploy key. The owner adds the same key on the new host.
          if (moved.public_key && !(await deployKeyDialog(this.core.app, moved.public_key).ask())) break;
          if (await this.verifyRepo(repo.id)) new Notice(t('repo.movedVerified'));
          break;
        }
        case 'rotate-key': {
          if (!(await sure(t('repo.rotateConfirm'), t('repo.rotate')))) return;
          const rotated = await this.core.api.updateRepo(repo.id, { rotate_key: true });
          if (rotated.public_key && (await deployKeyDialog(this.core.app, rotated.public_key).ask())) {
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
        case 'lfs': {
          await this.core.api.updateRepo(repo.id, { lfs_types: action.types });
          new Notice(t(action.types === null ? 'repo.lfsOff' : 'repo.lfsSaved'), 10_000);
          this.syncSoon();
          break;
        }
        case 'ignore': {
          await this.core.api.updateRepo(repo.id, { ignore: action.text });
          new Notice(t('repo.ignoreSaved'));
          this.syncSoon();
          break;
        }
        case 'add-owner': {
          // The full rights include the plugins that this vault runs.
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
          const text = self ? t('owner.removeSelf') : t('owner.removeOther', { user: action.username });
          if (!(await sure(text, t('button.remove')))) return;
          await this.core.api.removeOwner(repo.id, action.username);
          new Notice(t('owner.removed', { user: action.username }));
          break;
        }
        case 'disconnect': {
          if (!(await sure(t('repo.disconnectConfirm', { url: repo.url }), t('button.disconnect')))) return;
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

  /**
   * Offers to put the .gitignore of the repo on its ignore list, before the first
   * upload (docs/design/accounts.md, Connecting a repo). A closed dialog also
   * ignores the files: an owner can change the list later, but an API key in the
   * history of Git stays there.
   */
  private async importGitignore(repo: VerifiedRepoInfo): Promise<void> {
    const own = repo.ignore.split('\n').filter(Boolean);
    const { patterns, refused } = gitignorePatterns(repo.gitignore ?? '');
    const missing = patterns.filter((p) => !own.includes(p));
    if (missing.length === 0 && refused.length === 0) return;
    const text = missing.join('\n');
    const answer = await new GitignoreModal(this.core.app, text, refused).ask();
    const ignore = [...own, ...(answer ?? text).split('\n')].join('\n').trim();
    if (ignore !== repo.ignore) await this.core.api.updateRepo(repo.id, { ignore });
  }

  async verifyAndAttach(repoId: number): Promise<void> {
    const repo = await this.verifyRepo(repoId);
    if (!repo) return;
    await this.importGitignore(repo);
    await this.core.api.setRoot(this.core.settings.vaultId!, repoId);
    await this.core.refreshMe();
    new Notice(this.core.settings.autoSync ? t('repo.connectedAuto') : t('repo.connectedManual'));
    this.syncSoon();
  }
}
