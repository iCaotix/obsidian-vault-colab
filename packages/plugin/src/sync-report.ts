import { type MeResponse, type MountInfo, type OwnedShareInfo, syncLimits } from '@vault-collab/shared';
import { type TextKey, t, tn } from './i18n/index.ts';
import type { MountResult, PauseReason } from './sync/types.ts';

// The messages of a sync to the user. Automatic sync shows only new messages, and
// each message one time. Sync now also shows the summary.

export interface Note {
  text: string;
  duration?: number;
  /** Automatic sync shows it also when it showed the same text before. Each conflict copy of a note is new in its sync. */
  always?: true;
}

export function deviceLimits(limits: MeResponse['limits'], maxFileMib: number | null) {
  const service = syncLimits(limits);
  const own = maxFileMib === null ? Infinity : maxFileMib * 1024 ** 2;
  return { ...service, maxFileBytes: Math.min(service.maxFileBytes, own) };
}

/** The notices of a sync of all the mounts. If `quiet` is true, there is no summary. */
export function syncReport(
  results: readonly MountResult[],
  errors: readonly string[],
  o: { maxFileBytes: number; serviceMaxFileBytes: number; quiet: boolean },
): Note[] {
  const notes: Note[] = [];
  const sum = (k: 'pulled' | 'pushed' | 'merged' | 'deletedLocally' | 'readOnlyChanges') =>
    results.reduce((n, r) => n + r[k], 0);
  const parts = [t('report.pulled', { n: sum('pulled') }), t('report.pushed', { n: sum('pushed') })];
  if (sum('merged')) parts.push(t('report.merged', { n: sum('merged') }));
  if (sum('deletedLocally')) parts.push(t('report.deleted', { n: sum('deletedLocally') }));
  if (!o.quiet) notes.push({ text: t('report.summary', { parts: parts.join(', ') }) });
  const list = (
    k: 'conflicts' | 'replaced' | 'skipped' | 'caseCollisions' | 'refusedPaths' | 'failed',
    key: TextKey,
    duration: number,
    more?: { mib?: number; always?: true },
  ) => {
    const paths = results.flatMap((r) => r[k]).join('\n');
    if (paths) notes.push({ text: t(key, { paths, mib: more?.mib ?? '' }), duration, always: more?.always });
  };
  const mib = Math.round((o.maxFileBytes / 1024 ** 2) * 10) / 10;
  const ownLimit = o.maxFileBytes < o.serviceMaxFileBytes;
  list('conflicts', 'report.conflicts', 15_000, { always: true });
  list('replaced', 'report.replaced', 15_000);
  list('skipped', ownLimit ? 'report.skippedDevice' : 'report.skippedService', 15_000, { mib });
  list('caseCollisions', 'report.caseCollisions', 20_000);
  list('refusedPaths', 'report.refusedPaths', 20_000);
  list('failed', 'report.failed', 20_000);
  if (sum('readOnlyChanges')) notes.push({ text: tn('report.readOnly', sum('readOnlyChanges')) });
  if (errors.length) notes.push({ text: t('report.errors', { errors: errors.join('\n') }), duration: 15_000 });
  return notes;
}

export function pausedText(label: string, mount: MountInfo | undefined, reason: PauseReason): string {
  if (reason === 'share_broken') {
    const owner = mount?.shared_by;
    return owner ? t('paused.shareBroken', { label, owner }) : t('paused.shareBrokenNoOwner', { label });
  }
  if (mount?.kind === 'root') return t('paused.branchMissingRoot');
  return t('paused.branchMissingShare', { label });
}

/** For the owners. Null when there are no broken shares. */
export function brokenSharesText(owned: readonly OwnedShareInfo[]): string | null {
  const broken = owned.filter((s) => s.state === 'broken');
  if (broken.length === 0) return null;
  return t('sync.brokenShares', {
    list: broken.map((s) => t('sync.brokenShare', { path: s.path, recipient: s.recipient })).join('\n'),
  });
}
