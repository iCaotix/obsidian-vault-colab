import type { AutosaveMode, RepoInfo, VaultInfo } from '@vault-colab/shared';
import { t, tn } from './i18n/index.ts';

// This vault's repo, as its owners manage it from the plugin (design doc:
// Connecting a repo, Co-owners, Saved automatically).

/** This vault's repo, or the last one connected but not verified yet, which is not the vault's root until it is. */
export function managedRepo(vault: VaultInfo | null, repos: readonly RepoInfo[]): RepoInfo | null {
  const root = vault?.mounts.find((m) => m.kind === 'root');
  if (root) return repos.find((r) => r.id === root.repo_id) ?? null;
  return repos.findLast((r) => r.state === 'unverified') ?? null;
}

/** The size step for the repo's alerts, from GiB: at least 1 MiB. */
export const sizeStepBytes = (gib: number): number => Math.max(1024 ** 2, Math.round(gib * 1024 ** 3));

/** A quiet time before a repo saves by itself, from hours: from 10 minutes to a week. */
export const idleMinutes = (hours: number): number => Math.min(7 * 24 * 60, Math.max(10, Math.round(hours * 60)));

/** The notice once a repo's automatic saves are set. */
export function autosaveNotice(mode: AutosaveMode, minutes: number): string {
  if (mode === 'night') return t('autosave.night');
  if (mode === 'idle') return tn('autosave.idle', minutes / 60);
  return t('autosave.off');
}
