import { beforeEach, describe, expect, it } from 'vitest';
import { setLanguage } from '../src/i18n/index.ts';
import { activePause, liveStatusText, statusIcon, statusText, transferText, unsavedTotal } from '../src/status.ts';

beforeEach(() => setLanguage('en'));

describe('activePause', () => {
  it('ends a timed pause at its time, and keeps the other pause until the user resumes it', () => {
    expect(activePause(null, 1000)).toBeNull();
    expect(activePause({ until: null }, 1000)).toEqual({ until: null });
    expect(activePause({ until: 2000 }, 1000)).toEqual({ until: 2000 });
    expect(activePause({ until: 1000 }, 1000)).toBeNull();
  });
});

describe('statusText', () => {
  const synced = new Date(2026, 11, 11, 9, 30, 0);

  it('shows that the device is logged out, not synced, or the time of the sync, with the unsaved files and the pause', () => {
    expect(statusText({ loggedIn: false, lastSync: synced, unsaved: 3, pause: null, held: 0 })).toBe(
      'Vault Collab: logged out',
    );
    expect(statusText({ loggedIn: true, lastSync: null, unsaved: 0, pause: { until: null }, held: 0 })).toBe(
      'Vault Collab: not synced yet · paused',
    );
    expect(statusText({ loggedIn: true, lastSync: synced, unsaved: 0, pause: null, held: 0 })).toBe(
      `Vault Collab: synced ${synced.toLocaleTimeString()}`,
    );
    const until = new Date(2026, 11, 11, 10, 30).getTime();
    const time = new Date(until).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    expect(statusText({ loggedIn: true, lastSync: synced, unsaved: 2, pause: { until }, held: 0 })).toBe(
      `Vault Collab: synced ${synced.toLocaleTimeString()} · 2 unsaved · paused until ${time}`,
    );
    expect(statusText({ loggedIn: true, lastSync: synced, unsaved: 0, pause: null, held: 25 })).toBe(
      `Vault Collab: synced ${synced.toLocaleTimeString()} · 25 deletions wait`,
    );
  });
});

describe('statusIcon', () => {
  it('shows what needs the user: first the waiting deletions, then the pause, then the unsaved files', () => {
    const all = { loggedIn: true, held: 25, pause: { until: null }, unsaved: 3 };
    expect(statusIcon(all)).toEqual('trash-2');
    expect(statusIcon({ ...all, held: 0 })).toEqual('pause');
    expect(statusIcon({ ...all, held: 0, pause: null })).toEqual('save');
    expect(statusIcon({ ...all, held: 0, pause: null, unsaved: 0 })).toBeNull();
    expect(statusIcon({ ...all, loggedIn: false })).toBeNull();
  });
});

describe('liveStatusText', () => {
  it('shows the live state, the other users and read only, and shows nothing for a note that is not live', () => {
    expect(liveStatusText(null)).toBe('');
    expect(liveStatusText({ others: () => [], mode: 'rw' })).toBe('Live');
    expect(liveStatusText({ others: () => ['bob', 'carl'], mode: 'ro' })).toBe('Live with bob, carl, read only');
  });
});

describe('unsavedTotal', () => {
  it('adds the unsaved files of all the mounts', () => {
    expect(unsavedTotal([{ unsaved: 2 }, { unsaved: 0 }, { unsaved: 5 }])).toBe(7);
    expect(unsavedTotal([])).toBe(0);
  });
});

describe('transferText', () => {
  it('shows the file, the direction and the progress', () => {
    const t = { vaultPath: 'Films/2026/talk.mp4', done: 4, size: 10 };
    expect(transferText({ ...t, direction: 'send' })).toBe('sending talk.mp4, 40%');
    expect(transferText({ ...t, direction: 'receive', done: 0 })).toBe('receiving talk.mp4, 0%');
  });
});
