import { beforeEach, describe, expect, it } from 'vitest';
import { setLanguage } from '../src/i18n/index.ts';
import { autosaveNotice, idleMinutes, managedRepo, sizeStepBytes } from '../src/repos.ts';
import { mount, repo, vault } from './fixtures.ts';

// This vault's repo, as its owners manage it (repos.ts).

beforeEach(() => setLanguage('en'));

describe('managedRepo', () => {
  it("is the vault's root, or else the last repo connected but not verified", () => {
    const repos = [repo({ id: 7 }), repo({ id: 8, state: 'unverified' }), repo({ id: 9, state: 'unverified' })];
    expect(managedRepo(vault(mount({ id: 1, kind: 'root', repo_id: 7 })), repos)?.id).toBe(7);
    expect(managedRepo(vault(), repos)?.id).toBe(9);
    expect(managedRepo(vault(), [repo({ id: 7 })])).toBeNull();
    expect(managedRepo(vault(mount({ id: 1, kind: 'root', repo_id: 99 })), repos)).toBeNull();
  });
});

describe('the automatic save settings', () => {
  it('keep a quiet time between 10 minutes and a week, and a size step of at least 1 MiB', () => {
    expect(idleMinutes(2)).toBe(120);
    expect(idleMinutes(0.01)).toBe(10);
    expect(idleMinutes(1000)).toBe(7 * 24 * 60);
    expect(sizeStepBytes(1)).toBe(1024 ** 3);
    expect(sizeStepBytes(0)).toBe(1024 ** 2);
  });

  it('say what the repo does now', () => {
    expect(autosaveNotice('idle', 60)).toContain('for 1 hour.');
    expect(autosaveNotice('idle', 90)).toContain('for 1.5 hours.');
    expect(autosaveNotice('night', 120)).toBe('Changes nobody saved are saved every night.');
    expect(autosaveNotice('off', 120)).toBe('Changes nobody saved stay unsaved until someone saves.');
  });
});
