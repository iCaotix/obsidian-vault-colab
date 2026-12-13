import { t } from './i18n/index.ts';
import type { Transfer } from './sync/types.ts';

// The text of the status bar (TODO: Settings, "Pause automatic sync"). It shows
// the login status, the time of the last sync, the number of unsaved files, and
// a pause of automatic sync. It also shows the status of the live note.

export type Pause = { until: number | null };

/** The current pause of automatic sync. A timed pause ends at its time. */
export function activePause(pause: Pause | null, now = Date.now()): Pause | null {
  if (pause?.until != null && pause.until <= now) return null;
  return pause;
}

const hourMinute = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

/** The line in the status bar when no sync runs. */
export function statusText(s: {
  loggedIn: boolean;
  lastSync: Date | null;
  unsaved: number;
  pause: Pause | null;
}): string {
  const paused = !s.pause
    ? ''
    : s.pause.until === null
      ? t('status.paused')
      : t('status.pausedUntil', { time: hourMinute(s.pause.until) });
  if (!s.loggedIn) return t('status.loggedOut');
  if (!s.lastSync) return t('status.notSynced', { paused });
  const unsaved = s.unsaved > 0 ? t('status.unsaved', { n: s.unsaved }) : '';
  return t('status.synced', { time: s.lastSync.toLocaleTimeString(), unsaved, paused });
}

/** The live status of the active note: live, the other users who are in it, and read only. '' when it is not live. */
export function liveStatusText(note: { others(): string[]; mode: 'rw' | 'ro' } | null): string {
  if (!note) return '';
  const others = note.others();
  const mode = note.mode === 'ro' ? t('live.readOnly') : '';
  return (others.length > 0 ? t('live.statusWith', { names: others.join(', ') }) : t('live.status')) + mode;
}

/** The number of files that are synced but not saved, in all the mounts of the vault. */
export const unsavedTotal = (mounts: readonly { unsaved: number }[]): number =>
  mounts.reduce((n, m) => n + m.unsaved, 0);

/** "sending talk.mp4, 40%": the transfer of a large file. */
export function transferText({ direction, vaultPath, done, size }: Transfer): string {
  const file = vaultPath.slice(vaultPath.lastIndexOf('/') + 1);
  const percent = Math.floor((done / size) * 100);
  return t(direction === 'send' ? 'sync.sending' : 'sync.receiving', { file, percent });
}
