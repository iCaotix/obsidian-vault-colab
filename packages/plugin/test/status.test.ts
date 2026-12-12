import { beforeEach, describe, expect, it } from 'vitest';
import { setLanguage } from '../src/i18n/index.ts';
import { activePause, liveStatusText, statusText, transferText, unsavedTotal } from '../src/status.ts';

// The status bar's texts (status.ts).

beforeEach(() => setLanguage('en'));

describe('activePause', () => {
  it('ends a pause for a time once the time came, and keeps one until resumed', () => {
    expect(activePause(null, 1000)).toBeNull();
    expect(activePause({ until: null }, 1000)).toEqual({ until: null });
    expect(activePause({ until: 2000 }, 1000)).toEqual({ until: 2000 });
    expect(activePause({ until: 1000 }, 1000)).toBeNull();
  });
});

describe('statusText', () => {
  const synced = new Date(2026, 11, 11, 9, 30, 0);

  it('says logged out, not synced yet, or when it synced, with the unsaved files and the pause', () => {
    expect(statusText({ loggedIn: false, lastSync: synced, unsaved: 3, pause: null })).toBe('Vault Colab: logged out');
    expect(statusText({ loggedIn: true, lastSync: null, unsaved: 0, pause: { until: null } })).toBe(
      'Vault Colab: not synced yet · paused',
    );
    expect(statusText({ loggedIn: true, lastSync: synced, unsaved: 0, pause: null })).toBe(
      `Vault Colab: synced ${synced.toLocaleTimeString()}`,
    );
    const until = new Date(2026, 11, 11, 10, 30).getTime();
    const time = new Date(until).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    expect(statusText({ loggedIn: true, lastSync: synced, unsaved: 2, pause: { until } })).toBe(
      `Vault Colab: synced ${synced.toLocaleTimeString()} · 2 unsaved · paused until ${time}`,
    );
  });
});

describe('liveStatusText', () => {
  it('says live, with whom, and read only; nothing for a note that is not live', () => {
    expect(liveStatusText(null)).toBe('');
    expect(liveStatusText({ others: () => [], mode: 'rw' })).toBe('Live');
    expect(liveStatusText({ others: () => ['bob', 'carl'], mode: 'ro' })).toBe('Live with bob, carl, read only');
  });
});

describe('unsavedTotal', () => {
  it("adds every mount's unsaved files", () => {
    expect(unsavedTotal([{ unsaved: 2 }, { unsaved: 0 }, { unsaved: 5 }])).toBe(7);
    expect(unsavedTotal([])).toBe(0);
  });
});

describe('transferText', () => {
  it('names the file, the direction and how far it is', () => {
    const t = { vaultPath: 'Films/2026/talk.mp4', done: 4, size: 10 };
    expect(transferText({ ...t, direction: 'send' })).toBe('sending talk.mp4, 40%');
    expect(transferText({ ...t, direction: 'receive', done: 0 })).toBe('receiving talk.mp4, 0%');
  });
});
