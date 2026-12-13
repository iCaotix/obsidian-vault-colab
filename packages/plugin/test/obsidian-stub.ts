// The npm package obsidian contains only types. Tests import the Obsidian layer
// of the plugin through this stub (see vitest.config.ts).
export const requestUrl = () => {
  throw new Error('requestUrl is not available in tests');
};
export class AbstractInputSuggest {}
export class Modal {}
export class Plugin {}
export class PluginSettingTab {}
export class Setting {}
export class Notice {
  /** The text of all the notices, for tests of the messages to the user. */
  static readonly shown: string[] = [];
  constructor(text = '') {
    Notice.shown.push(text);
  }
}
export class TFile {}
export class TFolder {}
export class MarkdownView {}
export class FileView {}
export const Platform = { isMobile: false };
export const getLanguage = () => 'en';
export { parse as parseYaml } from 'yaml';
