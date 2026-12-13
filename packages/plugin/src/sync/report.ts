import { type MeResponse, type MountInfo, type OwnedShareInfo, type RepoInfo, syncLimits } from '@vault-colab/shared';
import { t, tn } from '../i18n/index.ts';
import type { MountResult, PauseReason } from './types.ts';

// The messages of a sync to the user: one notice for each type of message, and
// how long it shows (null: the default of Obsidian). Automatic sync shows only
// new messages, and each message one time. Sync now also shows the summary.

export interface Note {
  text: string;
  duration?: number;
}

/** The limits of the service, with the file size limit of this device when it is lower. */
export function deviceLimits(limits: MeResponse['limits'], maxFileMib: number | null) {
  const service = syncLimits(limits);
  const own = maxFileMib === null ? Infinity : maxFileMib * 1024 ** 2;
  return { ...service, maxFileBytes: Math.min(service.maxFileBytes, own) };
}

/**
 * The notices of a sync of all the mounts, in this sequence:
 *
 * - the summary, if not `quiet`
 * - conflicts
 * - settings that a first sync replaced with those of the vault
 * - files that are too large, with the limit that applies
 * - case collisions
 * - rejected paths
 * - read-only changes
 * - errors
 */
export function syncReport(
  results: readonly MountResult[],
  errors: readonly string[],
  o: { maxFileBytes: number; serviceMaxFileBytes: number; quiet: boolean },
): Note[] {
  const notes: Note[] = [];
  const sum = (k: 'pulled' | 'pushed' | 'merged' | 'deletedLocally' | 'readOnlyChanges') =>
    results.reduce((n, r) => n + r[k], 0);
  const all = (k: 'conflicts' | 'replaced' | 'skipped' | 'caseCollisions' | 'refusedPaths') =>
    results.flatMap((r) => r[k]);
  const parts = [t('report.pulled', { n: sum('pulled') }), t('report.pushed', { n: sum('pushed') })];
  if (sum('merged')) parts.push(t('report.merged', { n: sum('merged') }));
  if (sum('deletedLocally')) parts.push(t('report.deleted', { n: sum('deletedLocally') }));
  if (!o.quiet) notes.push({ text: t('report.summary', { parts: parts.join(', ') }) });
  const conflicts = all('conflicts');
  if (conflicts.length) notes.push({ text: t('report.conflicts', { paths: conflicts.join('\n') }), duration: 15_000 });
  const replaced = all('replaced');
  if (replaced.length) notes.push({ text: t('report.replaced', { paths: replaced.join('\n') }), duration: 15_000 });
  const skipped = all('skipped');
  if (skipped.length) {
    const mib = Math.round((o.maxFileBytes / 1024 ** 2) * 10) / 10;
    const own = o.maxFileBytes < o.serviceMaxFileBytes;
    const key = own ? 'report.skippedDevice' : 'report.skippedService';
    notes.push({ text: t(key, { mib, paths: skipped.join('\n') }), duration: 15_000 });
  }
  const collisions = all('caseCollisions');
  if (collisions.length) {
    notes.push({ text: t('report.caseCollisions', { paths: collisions.join('\n') }), duration: 20_000 });
  }
  const refused = all('refusedPaths');
  if (refused.length) notes.push({ text: t('report.refusedPaths', { paths: refused.join('\n') }), duration: 20_000 });
  if (sum('readOnlyChanges')) notes.push({ text: tn('report.readOnly', sum('readOnlyChanges')) });
  if (errors.length) notes.push({ text: t('report.errors', { errors: errors.join('\n') }), duration: 15_000 });
  return notes;
}

/** The reason for the pause of a mount, and the person who can correct it. */
export function pausedText(label: string, mount: MountInfo | undefined, reason: PauseReason): string {
  if (reason === 'share_broken') {
    const owner = mount?.shared_by;
    return owner ? t('paused.shareBroken', { label, owner }) : t('paused.shareBrokenNoOwner', { label });
  }
  if (mount?.kind === 'root') return t('paused.branchMissingRoot');
  return t('paused.branchMissingShare', { label });
}

/**
 * Design doc: "Push access lost". Owners see the repo and the necessary steps.
 * A recipient sees only the owner of the folder, and never the location of the
 * repo.
 */
export function noPushText(
  label: string,
  mount: MountInfo | undefined,
  changes: number,
  repos: readonly RepoInfo[],
): string {
  const held = tn('noPush.held', changes);
  if (mount?.kind === 'root') {
    const repo = repos.find((r) => r.id === mount.repo_id);
    return t('noPush.root', { repo: repo?.url ?? t('noPush.thisRepo'), held });
  }
  const owner = mount?.shared_by;
  return owner ? t('noPush.share', { label, owner, held }) : t('noPush.shareNoOwner', { label, held });
}

/** The shares of the user that have no folder in their repo, for its owners. Null when there are none. */
export function brokenSharesText(owned: readonly OwnedShareInfo[]): string | null {
  const broken = owned.filter((s) => s.state === 'broken');
  if (broken.length === 0) return null;
  return t('sync.brokenShares', {
    list: broken.map((s) => t('sync.brokenShare', { path: s.path, recipient: s.recipient })).join('\n'),
  });
}
