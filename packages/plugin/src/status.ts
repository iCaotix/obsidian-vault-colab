import { t, tn } from './i18n/index.ts';
import type { Transfer } from './sync/types.ts';

export type Pause = { until: number | null };

/** A timed pause ends at its time. */
export function activePause(pause: Pause | null, now = Date.now()): Pause | null {
  if (pause?.until != null && pause.until <= now) return null;
  return pause;
}

const hourMinute = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

export function statusText(s: {
  loggedIn: boolean;
  lastSync: Date | null;
  unsaved: number;
  pause: Pause | null;
  /** The number of deletions that wait for the answer of the user. */
  held: number;
}): string {
  const paused = !s.pause
    ? ''
    : s.pause.until === null
      ? t('status.paused')
      : t('status.pausedUntil', { time: hourMinute(s.pause.until) });
  if (!s.loggedIn) return t('status.loggedOut');
  if (!s.lastSync) return t('status.notSynced', { paused });
  const unsaved = s.unsaved > 0 ? t('status.unsaved', { n: s.unsaved }) : '';
  const held = s.held > 0 ? tn('status.held', s.held) : '';
  return t('status.synced', { time: s.lastSync.toLocaleTimeString(), unsaved: unsaved + held, paused });
}

/**
 * The icon in the header of the note on a phone. Null when nothing needs the
 * user. Only the first of these conditions shows, because the menu shows all.
 */
export function statusIcon(s: {
  loggedIn: boolean;
  unsaved: number;
  pause: Pause | null;
  held: number;
}): string | null {
  if (!s.loggedIn) return null;
  if (s.held > 0) return 'trash-2';
  if (s.pause) return 'pause';
  return s.unsaved > 0 ? 'save' : null;
}

/** '' when the note is not live. */
export function liveStatusText(note: { others(): string[]; mode: 'rw' | 'ro' } | null): string {
  if (!note) return '';
  const others = note.others();
  const mode = note.mode === 'ro' ? t('live.readOnly') : '';
  return (others.length > 0 ? t('live.statusWith', { names: others.join(', ') }) : t('live.status')) + mode;
}

export const unsavedTotal = (mounts: readonly { unsaved: number }[]): number =>
  mounts.reduce((n, m) => n + m.unsaved, 0);

/** "sending talk.mp4, 40%". */
export function transferText({ direction, vaultPath, done, size }: Transfer): string {
  const file = vaultPath.slice(vaultPath.lastIndexOf('/') + 1);
  const percent = Math.floor((done / size) * 100);
  return t(direction === 'send' ? 'sync.sending' : 'sync.receiving', { file, percent });
}
