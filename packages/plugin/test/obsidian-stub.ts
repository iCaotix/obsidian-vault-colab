// The obsidian npm package ships types only. Tests import the plugin's
// Obsidian layer through this stub (see vitest.config.ts).
export const requestUrl = () => {
  throw new Error('requestUrl is not available in tests');
};
export class AbstractInputSuggest {}
export class Modal {}
export class Plugin {}
export class PluginSettingTab {}
export class Setting {}
export class Notice {
  /** Every notice's text, for tests of what the user is told. */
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
