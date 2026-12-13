import { afterEach, describe, expect, it } from 'vitest';
import { de } from '../src/i18n/de.ts';
import { en } from '../src/i18n/en.ts';
import { setLanguage, stateText, type TextKey, t, tn } from '../src/i18n/index.ts';

// The texts of the plugin in English and German (i18n/). They have the same
// keys, and each text has the same {placeholders}. Thus a translation does not
// lose a value.

/**
 * The placeholders in a text. A placeholder can occur more than one time,
 * because this is sometimes necessary for the German word sequence.
 */
const placeholders = (text: string) => [...new Set([...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]))].sort();

afterEach(() => setLanguage('en'));

describe('the German texts', () => {
  it('have all the keys of the English texts, each with the same placeholders', () => {
    expect(Object.keys(de).sort()).toEqual(Object.keys(en).sort());
    for (const key of Object.keys(en) as TextKey[]) {
      expect(placeholders(de[key]), key).toEqual(placeholders(en[key]));
      expect(de[key].trim(), key).not.toBe('');
    }
  });

  it('have pairs for a count: each .one has its .other', () => {
    for (const key of Object.keys(en).filter((k) => k.endsWith('.one'))) {
      expect(Object.keys(en), key).toContain(key.replace(/\.one$/, '.other'));
    }
  });
});

describe('t', () => {
  it('uses the language: German for de and its regions, English for all other languages', () => {
    setLanguage('de');
    expect(t('command.save')).toBe('Speichern');
    setLanguage('de-AT');
    expect(t('command.save')).toBe('Speichern');
    setLanguage('fr');
    expect(t('command.save')).toBe('Save');
  });

  it('replaces placeholders, shows a placeholder that has no value, and selects the form for a count', () => {
    setLanguage('de');
    expect(t('share.done', { path: 'Trip', recipient: 'bob' })).toBe('Trip mit bob geteilt.');
    expect(t('share.done', { path: 'Trip' })).toBe('Trip mit {recipient} geteilt.');
    expect(tn('save.done', 1)).toBe('Vault Colab: 1 Datei gespeichert.');
    expect(tn('save.done', 3)).toBe('Vault Colab: 3 Dateien gespeichert.');
    expect(stateText('broken')).toBe('pausiert, Ordner fehlt');
    expect(stateText('something new')).toBe('something new');
  });
});
