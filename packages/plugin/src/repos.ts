import type { AutosaveMode, RepoInfo, VaultInfo } from '@vault-colab/shared';
import { t, tn } from './i18n/index.ts';

// The repo of this vault, as its owners manage it from the plugin (design doc:
// Connecting a repo, Co-owners, Saved automatically).

/**
 * The repo of this vault, or the last repo that is connected but not verified.
 * That repo is not the root of the vault until it is verified.
 */
export function managedRepo(vault: VaultInfo | null, repos: readonly RepoInfo[]): RepoInfo | null {
  const root = vault?.mounts.find((m) => m.kind === 'root');
  if (root) return repos.find((r) => r.id === root.repo_id) ?? null;
  return repos.findLast((r) => r.state === 'unverified') ?? null;
}

/** The size step for the alerts of the repo, from GiB. The minimum is 1 MiB. */
export const sizeStepBytes = (gib: number): number => Math.max(1024 ** 2, Math.round(gib * 1024 ** 3));

/**
 * The time without changes before an automatic save of a repo, from hours. The
 * minimum is 10 minutes and the maximum is one week.
 */
export const idleMinutes = (hours: number): number => Math.min(7 * 24 * 60, Math.max(10, Math.round(hours * 60)));

/** The notice after a change of the automatic save setting of a repo. */
export function autosaveNotice(mode: AutosaveMode, minutes: number): string {
  if (mode === 'night') return t('autosave.night');
  if (mode === 'idle') return tn('autosave.idle', minutes / 60);
  return t('autosave.off');
}
