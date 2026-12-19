import { beforeEach, describe, expect, it } from 'vitest';
import { setLanguage } from '../src/i18n/index.ts';
import { lfsTypes } from '../src/obsidian/modals/manage-repo.ts';
import { autosaveNotice, idleMinutes, managedRepo, sizeStepBytes } from '../src/repos.ts';
import { mount, repo, vault } from './fixtures.ts';

beforeEach(() => setLanguage('en'));

describe('managedRepo', () => {
  it('is the root of the vault, or the last repo that is connected but not verified', () => {
    const repos = [repo({ id: 7 }), repo({ id: 8, state: 'unverified' }), repo({ id: 9, state: 'unverified' })];
    expect(managedRepo(vault(mount({ id: 1, kind: 'root', repo_id: 7 })), repos)?.id).toBe(7);
    expect(managedRepo(vault(), repos)?.id).toBe(9);
    expect(managedRepo(vault(), [repo({ id: 7 })])).toBeNull();
    expect(managedRepo(vault(mount({ id: 1, kind: 'root', repo_id: 99 })), repos)).toBeNull();
  });
});

describe('the automatic save settings', () => {
  it('keep a time without changes between 10 minutes and one week, and a size step of 1 MiB or more', () => {
    expect(idleMinutes(2)).toBe(120);
    expect(idleMinutes(0.01)).toBe(10);
    expect(idleMinutes(1000)).toBe(7 * 24 * 60);
    expect(sizeStepBytes(1)).toBe(1024 ** 3);
    expect(sizeStepBytes(0)).toBe(1024 ** 2);
  });

  it('tell what the repo does now', () => {
    expect(autosaveNotice('idle', 60)).toContain('after 1 hour without changes.');
    expect(autosaveNotice('idle', 90)).toContain('after 1.5 hours without changes.');
    expect(autosaveNotice('night', 120)).toBe('The service saves unsaved changes each night.');
    expect(autosaveNotice('off', 120)).toBe('Unsaved changes stay unsaved until a user saves them.');
  });
});

describe('lfsTypes', () => {
  it('reads extensions with or without a dot, in lower case, and refuses the types that the service merges', () => {
    expect(lfsTypes('PNG, *.jpg .pdf\npng')).toEqual({ types: ['jpg', 'pdf', 'png'], refused: [] });
    expect(lfsTypes('md mp4 canvas a/b')).toEqual({ types: ['mp4'], refused: ['md', 'canvas', 'a/b'] });
    expect(lfsTypes('  ')).toEqual({ types: [], refused: [] });
  });
});
