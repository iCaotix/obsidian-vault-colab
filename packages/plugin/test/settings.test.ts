import { describe, expect, it } from 'vitest';
import { defaultSettings, loadSettings, type Secrets, storeSettings, TOKENS_SECRET } from '../src/settings.ts';

// The settings of the plugin (settings.ts).

/** A keychain in memory that counts its writes. */
function keychain(entries: Record<string, string> = {}): Secrets & { entries: Record<string, string>; writes: number } {
  return {
    entries,
    writes: 0,
    getSecret(id) {
      return this.entries[id] ?? null;
    },
    setSecret(id, secret) {
      this.entries[id] = secret;
      this.writes++;
    },
  };
}

describe('loadSettings', () => {
  it('uses the defaults for values that are missing in data.json, and keeps the other values', () => {
    const s = loadSettings({ username: 'alice', autoSync: false }, false, keychain());
    expect(s).toMatchObject({ username: 'alice', autoSync: false, live: true, sendDelaySeconds: 2, ignore: null });
    expect(loadSettings(null, false, keychain())).toEqual(defaultSettings(false));
  });

  it('gives each load its own objects, thus a change does not go into the defaults', () => {
    const first = loadSettings(null, false, keychain());
    first.sizeWarned[7] = 3;
    first.pendingRenames.push(['a.md', 'b.md']);
    const second = loadSettings(null, false, keychain());
    expect(second.sizeWarned).toEqual({});
    expect(second.pendingRenames).toEqual([]);
  });

  it('uses the type of the device as its name until the user gives a name', () => {
    expect(defaultSettings(true).deviceName).not.toBe(defaultSettings(false).deviceName);
  });

  it('reads the session tokens from the keychain, never from data.json', () => {
    const remote = { url: 'https://peer.example', token: 'stale', vaultId: 3, username: 'alice@peer' };
    const secrets = keychain({
      [TOKENS_SECRET]: JSON.stringify({ home: 'home-token', remote: { peer: 'peer-token' } }),
    });
    const s = loadSettings({ token: 'old', remoteSessions: { peer: remote, other: remote } }, false, secrets);
    expect(s.token).toBe('home-token');
    expect(s.remoteSessions.peer).toEqual({ ...remote, token: 'peer-token' });
    expect(s.remoteSessions.other?.token).toBeNull();
  });

  it('is logged out if the keychain entry is missing, empty or not readable', () => {
    for (const entry of [undefined, '', 'not json']) {
      const secrets = keychain(entry === undefined ? {} : { [TOKENS_SECRET]: entry });
      expect(loadSettings({ token: 'old' }, false, secrets).token).toBeNull();
    }
  });
});

describe('storeSettings', () => {
  const remote = { url: 'https://peer.example', token: 'peer-token', vaultId: 3, username: 'alice@peer' };

  it('removes the tokens from the data for data.json, and puts them in the keychain', () => {
    const secrets = keychain();
    const s = { ...defaultSettings(false), username: 'alice', token: 'home-token', remoteSessions: { peer: remote } };
    const stored = storeSettings(s, secrets);
    expect(JSON.stringify(stored)).not.toContain('token');
    expect(stored).toMatchObject({ username: 'alice', remoteSessions: { peer: { url: remote.url, vaultId: 3 } } });
    expect(s.token).toBe('home-token');
    expect(loadSettings(stored, false, secrets)).toEqual(s);
  });

  it('writes to the keychain only when a token changed', () => {
    const secrets = keychain();
    const s = defaultSettings(false);
    storeSettings(s, secrets);
    expect(secrets.writes).toBe(0);
    s.token = 'home-token';
    storeSettings(s, secrets);
    storeSettings(s, secrets);
    expect(secrets.writes).toBe(1);
    s.token = null;
    storeSettings(s, secrets);
    expect(secrets.entries[TOKENS_SECRET]).toBe('');
    expect(secrets.writes).toBe(2);
  });
});
