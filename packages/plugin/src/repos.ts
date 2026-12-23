import type { AutosaveMode, RepoInfo, VaultInfo } from '@vault-collab/shared';
import { t, tn } from './i18n/index.ts';
import { rootMount } from './shares.ts';

/**
 * The repo of this vault, or the last repo that is connected but not verified.
 * That repo is not the root of the vault until it is verified.
 */
export function managedRepo(vault: VaultInfo | null, repos: readonly RepoInfo[]): RepoInfo | null {
  const root = rootMount(vault);
  if (root) return repos.find((r) => r.id === root.repo_id) ?? null;
  return repos.findLast((r) => r.state === 'unverified') ?? null;
}

export const sizeStepBytes = (gib: number): number => Math.max(1024 ** 2, Math.round(gib * 1024 ** 3));

export const idleMinutes = (hours: number): number => Math.min(7 * 24 * 60, Math.max(10, Math.round(hours * 60)));

export function autosaveNotice(mode: AutosaveMode, minutes: number): string {
  if (mode === 'night') return t('autosave.night');
  if (mode === 'idle') return tn('autosave.idle', minutes / 60);
  return t('autosave.off');
}
