import type { SnapshotInfo } from '@vault-collab/shared';
import { type TAbstractFile, TFile } from 'obsidian';
import { beforeEach, describe, expect, it } from 'vitest';
import { WebPageCommands } from '../src/obsidian/web-pages.ts';
import type { WebPageEntry } from '../src/web-page.ts';
import { shown, testCore } from './parts.ts';

const page: SnapshotInfo = {
  id: 'p',
  size_bytes: 10,
  created_at: '2026-12-01T00:00:00Z',
  updated_at: null,
  expires_at: null,
};

const entry = (path?: string): WebPageEntry => ({
  key: 'k',
  service: 'https://a',
  username: 'alice',
  title: 'Rome',
  created_at: page.created_at,
  ...(path && { path }),
});

const note = (path: string) => Object.assign(new TFile(), { path, extension: 'md', basename: 'Rome' });

function setup(o: { entry: WebPageEntry; snapshots?: SnapshotInfo[]; files?: TAbstractFile[] }) {
  const parts = testCore({
    me: { snapshots: o.snapshots ?? [page] },
    settings: { serviceUrl: 'https://a', webPages: { p: o.entry } },
  });
  Object.assign(parts.core.app.vault, {
    getAbstractFileByPath: (path: string) => o.files?.find((f) => f.path === path) ?? null,
  });
  return { ...parts, commands: new WebPageCommands(parts.core) };
}

beforeEach(() => {
  shown.length = 0;
});

describe('the update of a web page', () => {
  it('tells why it is not possible', async () => {
    await setup({ entry: entry('Rome.md') }).commands.update('p');
    await setup({ entry: entry() }).commands.update('p');
    await setup({ entry: entry('Rome.md'), snapshots: [], files: [note('Rome.md')] }).commands.update('p');
    // The note is in a folder of a different person now.
    await setup({ entry: entry('Trip/Rome.md'), files: [note('Trip/Rome.md')] }).commands.update('p');
    expect(shown).toEqual([
      'Cannot update the web page: Rome.md is not in this vault now.',
      'This web page is not on the service now.',
      'This web page is not on the service now.',
      'You can share as a web page only notes that are in your own repo.',
    ]);
  });

  it('finds a note after its rename, but does not follow the files of the sync', async () => {
    const { commands, core, saved } = setup({ entry: entry('Rome.md') });
    await commands.renamed(note('.obsidian/plugins/vault-collab/state/old'), 'Rome.md');
    expect(core.settings.webPages.p?.path).toBe('Rome.md');
    expect(saved).toHaveLength(0);
    await commands.renamed(note('Italy/Rome.md'), 'Rome.md');
    expect(saved.at(-1)?.webPages.p?.path).toBe('Italy/Rome.md');
  });
});
