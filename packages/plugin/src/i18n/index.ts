import * as obsidian from 'obsidian';
import { de } from './de.ts';
import { en } from './en.ts';

// The plugin's texts in the language Obsidian shows (Settings → General →
// Language): German for `de`, English otherwise. Each text is a key in en.ts;
// de.ts has every key, which the type checker enforces. `{name}` in a text is
// filled from the values given to t(). A count picks `<key>.one` or
// `<key>.other`, as tn() does, which German and English agree on.

export type TextKey = keyof typeof en;
export type Texts = { readonly [K in TextKey]: string };
type Values = Record<string, string | number>;

const LANGUAGES: Record<string, Texts> = { en, de };

let texts: Texts | null = null;

/** Obsidian's language: getLanguage() since 1.8.7, the stored setting before it. */
function obsidianLanguage(): string {
  try {
    const get = (obsidian as { getLanguage?: () => string }).getLanguage;
    if (typeof get === 'function') return get();
  } catch {
    // an older Obsidian, or a test without it
  }
  try {
    return globalThis.localStorage?.getItem('language') ?? 'en';
  } catch {
    return 'en';
  }
}

/** Use this language from now on, such as `de` or `en-GB`; for tests, and when Obsidian's changes. */
export function setLanguage(code: string): void {
  texts = LANGUAGES[code.toLowerCase().split(/[-_]/)[0] ?? 'en'] ?? en;
}

function current(): Texts {
  if (!texts) setLanguage(obsidianLanguage());
  return texts!;
}

function fill(text: string, values: Values = {}): string {
  return text.replace(/\{(\w+)\}/g, (all, name: string) => (name in values ? String(values[name]) : all));
}

/** The text for `key` in the current language, `{name}` filled from `values`. */
export function t(key: TextKey, values?: Values): string {
  return fill(current()[key] ?? en[key], values);
}

type CountKey = TextKey extends infer K ? (K extends `${infer B}.one` ? B : never) : never;

/** The text for `count` of something: `<key>.one` for 1, `<key>.other` for any other count, with `{n}` filled. */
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

/** A repo's or a share's state, such as `ok` or `broken`, in words; unknown ones as they are. */
export function stateText(state: string): string {
  const key = `state.${state}`;
  return key in en ? t(key as TextKey) : state;
}
