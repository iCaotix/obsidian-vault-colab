import { getLanguage } from 'obsidian';
import { de } from './de.ts';
import { en } from './en.ts';

// The texts of the plugin in the language that Obsidian uses (Settings →
// General → Language). `de` gives German, and all other languages give English.
// Each text is a key in en.ts. The type checker makes sure that de.ts has all
// the keys. The values given to t() replace `{name}` in a text. A count selects
// `<key>.one` or `<key>.other`, as in tn(). This rule is the same for German
// and English.

export type TextKey = keyof typeof en;
export type Texts = { readonly [K in TextKey]: string };
type Values = Record<string, string | number>;

const LANGUAGES: Record<string, Texts> = { en, de };

let texts: Texts | null = null;

/**
 * Use this language from now on, for example `de` or `en-GB`. This is for
 * tests, and for a change of the language in Obsidian.
 */
export function setLanguage(code: string): void {
  texts = LANGUAGES[code.toLowerCase().split(/[-_]/)[0] ?? 'en'] ?? en;
}

function current(): Texts {
  if (!texts) setLanguage(getLanguage());
  return texts!;
}

function fill(text: string, values: Values = {}): string {
  return text.replace(/\{(\w+)\}/g, (all, name: string) => (name in values ? String(values[name]) : all));
}

/** The text for `key` in the current language. `values` replace each `{name}`. */
export function t(key: TextKey, values?: Values): string {
  return fill(current()[key] ?? en[key], values);
}

type CountKey = TextKey extends infer K ? (K extends `${infer B}.one` ? B : never) : never;

/**
 * The text for a number of items: `<key>.one` for 1 and `<key>.other` for all
 * other counts. The count replaces `{n}`.
 */
export function tn(key: CountKey, count: number, values: Values = {}): string {
  return t(`${key}.${count === 1 ? 'one' : 'other'}` as TextKey, { n: count, ...values });
}

/** A size in bytes: "512 B", "1.5 KiB", "12.3 MiB", "2.05 GiB". */
export function sizeText(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KiB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GiB`;
}

/** The state of a repo or a share in words, for example `ok` or `broken`. An unknown state stays as it is. */
export function stateText(state: string): string {
  const key = `state.${state}`;
  return key in en ? t(key as TextKey) : state;
}
