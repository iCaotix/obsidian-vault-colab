import { afterEach, describe, expect, it } from 'vitest';
import { de } from '../src/i18n/de.ts';
import { en } from '../src/i18n/en.ts';
import { setLanguage, stateText, type TextKey, t, tn } from '../src/i18n/index.ts';

// The plugin's texts in English and German (i18n/): the same keys, and in
// each text the same {placeholders}, so a translation never drops a value.

/** Which placeholders a text uses; one may appear more than once, as German word order needs. */
const placeholders = (text: string) => [...new Set([...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]))].sort();

afterEach(() => setLanguage('en'));

describe('the German texts', () => {
  it('have every key of the English ones, each with the same placeholders', () => {
    expect(Object.keys(de).sort()).toEqual(Object.keys(en).sort());
    for (const key of Object.keys(en) as TextKey[]) {
      expect(placeholders(de[key]), key).toEqual(placeholders(en[key]));
      expect(de[key].trim(), key).not.toBe('');
    }
  });

  it('come in pairs for a count: each .one has its .other', () => {
    for (const key of Object.keys(en).filter((k) => k.endsWith('.one'))) {
      expect(Object.keys(en), key).toContain(key.replace(/\.one$/, '.other'));
    }
  });
});

describe('t', () => {
  it('follows the language: German for de and its regions, English for anything else', () => {
    setLanguage('de');
    expect(t('command.save')).toBe('Speichern');
    setLanguage('de-AT');
    expect(t('command.save')).toBe('Speichern');
    setLanguage('fr');
    expect(t('command.save')).toBe('Save');
  });

  it('fills placeholders, leaves a missing one visible, and picks the form for a count', () => {
    setLanguage('de');
    expect(t('share.done', { path: 'Trip', recipient: 'bob' })).toBe('Trip mit bob geteilt.');
    expect(t('share.done', { path: 'Trip' })).toBe('Trip mit {recipient} geteilt.');
    expect(tn('save.done', 1)).toBe('Vault Colab: 1 Datei gespeichert.');
    expect(tn('save.done', 3)).toBe('Vault Colab: 3 Dateien gespeichert.');
    expect(stateText('broken')).toBe('pausiert, Ordner fehlt');
    expect(stateText('something new')).toBe('something new');
  });
});
