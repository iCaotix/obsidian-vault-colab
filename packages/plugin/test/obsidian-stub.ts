// The npm package obsidian contains only types. Tests import the Obsidian layer
// of the plugin through this stub (see vitest.config.ts).
import { StateField } from '@codemirror/state';

export const requestUrl = () => {
  throw new Error('requestUrl is not available in tests');
};
export class AbstractInputSuggest {}
export class Modal {}
export class Plugin {}
export class PluginSettingTab {}
export class Setting {}
export class Notice {
  static readonly shown: string[] = [];
  constructor(text = '') {
    Notice.shown.push(text);
  }
}
export class TFile {}
export class TFolder {}
export class MarkdownView {}
export class ItemView {}
export class FileView {}
export class TextFileView {}
/** The file that an editor shows. A test sets it with `init`. */
export const editorInfoField = StateField.define<{ file: { path: string } | null }>({
  create: () => ({ file: null }),
  update: (info) => info,
});
export const Platform = { isMobile: false, isPhone: false };
export const getLanguage = () => 'en';
export { parse as parseYaml } from 'yaml';
