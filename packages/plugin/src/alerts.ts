import type { RepoInfo } from '@vault-colab/shared';
import { t } from './i18n/index.ts';

// Alerts about a repo that each device shows once (design doc: Rules for
// edge cases): it grew past another size step, or its history was rewritten.

/** "Repo grows large": a repo past a size step it was not warned about, and the step it is at now. */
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
 * "History rewritten": a force push dropped files, which every device
 * deleted. Its owners hear which, and the commit that still has them, once.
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
