import { describe, expect, it } from 'vitest';
import { defaultSettings, loadSettings } from '../src/settings.ts';

// The plugin's settings (settings.ts).

describe('loadSettings', () => {
  it('fills what data.json lacks from the defaults, and keeps what it has', () => {
    const s = loadSettings({ username: 'alice', autoSync: false }, false);
    expect(s).toMatchObject({ username: 'alice', autoSync: false, live: true, sendDelaySeconds: 2, ignore: null });
    expect(loadSettings(null, false)).toEqual(defaultSettings(false));
  });

  it('gives every load objects of its own, so one change never reaches the defaults', () => {
    const first = loadSettings(null, false);
    first.sizeWarned[7] = 3;
    first.pendingRenames.push(['a.md', 'b.md']);
    const second = loadSettings(null, false);
    expect(second.sizeWarned).toEqual({});
    expect(second.pendingRenames).toEqual([]);
  });

  it('names the device after its kind until it is named', () => {
    expect(defaultSettings(true).deviceName).not.toBe(defaultSettings(false).deviceName);
  });
});
