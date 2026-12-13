import type { RepoInfo } from '@vault-colab/shared';
import { t } from './i18n/index.ts';

// Alerts about a repo that each device shows one time (design doc: Rules for
// edge cases): the size of the repo passed the next size step, or its history
// was rewritten.

/** "Repo grows large": a repo that passed a size step without a warning, and its current step. */
export function sizeAlerts(
  repos: readonly RepoInfo[],
  warned: Readonly<Record<string, number>>,
): { repoId: number; level: number; text: string }[] {
  return repos.flatMap((repo) => {
    const level = Math.floor((repo.size_bytes ?? 0) / repo.size_alert_step);
    if (level <= (warned[repo.id] ?? 0)) return [];
    const gib = ((repo.size_bytes ?? 0) / 1024 ** 3).toFixed(1);
    return [{ repoId: repo.id, level, text: t('alert.size', { url: repo.url, gib }) }];
  });
}

/**
 * "History rewritten": a force push removed files, and all the devices deleted
 * them. The owners get the names of the files, and the commit that still
 * contains them, one time.
 */
export function historyAlerts(
  repos: readonly RepoInfo[],
  warned: Readonly<Record<string, string>>,
): { repoId: number; note: string; text: string }[] {
  return repos.flatMap((repo) => {
    const note = repo.state_detail;
    if (!note?.startsWith('history rewritten') || warned[repo.id] === note) return [];
    return [{ repoId: repo.id, note, text: `${repo.url}: ${note}` }];
  });
}
