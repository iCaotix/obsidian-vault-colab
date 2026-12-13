import { beforeEach, describe, expect, it } from 'vitest';
import { historyAlerts, sizeAlerts } from '../src/alerts.ts';
import { setLanguage } from '../src/i18n/index.ts';
import { repo } from './fixtures.ts';

// Alerts that each device shows one time (alerts.ts).

beforeEach(() => setLanguage('en'));

const GIB = 1024 ** 3;

describe('sizeAlerts', () => {
  it('warns one time for each size step that a repo passed, and again at the next step', () => {
    const big = repo({ id: 7, url: 'https://git.example/notes.git', size_bytes: 2.5 * GIB, size_alert_step: GIB });
    expect(sizeAlerts([big], {})).toEqual([
      { repoId: 7, level: 2, text: 'The size of the repo https://git.example/notes.git is now 2.5 GiB.' },
    ]);
    expect(sizeAlerts([big], { 7: 2 })).toEqual([]);
    expect(sizeAlerts([{ ...big, size_bytes: 3.1 * GIB }], { 7: 2 })).toHaveLength(1);
    expect(sizeAlerts([repo({ id: 8, size_bytes: null })], {})).toEqual([]);
  });
});

describe('historyAlerts', () => {
  it('shows a rewritten history one time for each note, and shows no other state detail', () => {
    const note = 'history rewritten at 2026-12-11: abc is not in the history of def';
    const rewritten = repo({ id: 7, url: 'u', state_detail: note });
    expect(historyAlerts([rewritten], {})).toEqual([{ repoId: 7, note, text: `u: ${note}` }]);
    expect(historyAlerts([rewritten], { 7: note })).toEqual([]);
    expect(historyAlerts([repo({ id: 7, state_detail: 'the backup failed' })], {})).toEqual([]);
  });
});
