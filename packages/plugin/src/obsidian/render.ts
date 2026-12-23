import {
  type App,
  Component,
  getLinkpath,
  MarkdownRenderer,
  requestUrl,
  setIcon,
  type TAbstractFile,
  TFile,
  TFolder,
} from 'obsidian';
import { toBase64 } from '../base64.ts';
import {
  expandCallouts,
  isAppSheet,
  isInternetUrl,
  mimeOf,
  type PageNote,
  pageBody,
  pageDocument,
  rootAttributes,
  sanitize,
  splitSelectors,
  variablesRule,
  wrapBlocks,
} from '../web-page.ts';
import { BASE_CSS } from '../web-page-css.ts';

// Renders notes for a web page (docs/design/web-pages.md, Rendering on the
// device). It uses the renderer of the reading view. Thus the page contains
// callouts, math, embeds and the output of community plugins. The page gets the
// values of the CSS variables, the base CSS of web-page-css.ts, and the rules of
// the theme, the snippets and the plugins that the notes use, but no rule of
// the CSS of Obsidian. Pictures and fonts go into the page as data: URLs.

/**
 * The renderer is done when the notes did not change for this time. Mermaid
 * and plugins such as Dataview finish after the promise of render. The device
 * renders all the notes first and then waits one time, because a wait for each
 * note uses most of the time of a large folder.
 */
const QUIET_MS = 1500;
const MAX_SETTLE_MS = 10_000;
/** More time for each note of a folder. */
const SETTLE_MS_PER_NOTE = 100;
/** Pseudo-classes and pseudo-elements that querySelector cannot match in a document that is not shown. */
const DYNAMIC_PSEUDO =
  /::?(?:before|after|marker|placeholder|selection|first-line|first-letter|backdrop|file-selector-button|cue|-webkit-[\w-]+|-moz-[\w-]+)(?:\([^)]*\))?|:(?:hover|focus|focus-visible|focus-within|active|visited|target|link|any-link|checked|disabled|enabled|placeholder-shown|indeterminate)\b/g;
/** A font after one of these in a font-family list is only a fallback. The reader's browser has a system font. */
const SYSTEM_FONT = /^(ui-sans-serif|ui-serif|ui-monospace|ui-rounded|system-ui|-apple-system)$/;

export interface RenderedPage {
  html: string;
  title: string;
  /** Notes outside the note or folder that an embed brought into the page. */
  outside: string[];
  /** Pictures and fonts that could not be read. */
  missing: string[];
}

/** The Markdown notes of a folder and its subfolders, sorted by path. */
export function notesIn(target: TAbstractFile): TFile[] {
  if (target instanceof TFile) return target.extension === 'md' ? [target] : [];
  const files: TFile[] = [];
  const walk = (folder: TFolder) => {
    for (const child of folder.children) {
      if (child instanceof TFolder) walk(child);
      else if (child instanceof TFile && child.extension === 'md') files.push(child);
    }
  };
  if (target instanceof TFolder) walk(target);
  return files.sort((a, b) => a.path.localeCompare(b.path));
}

function settle(el: HTMLElement, maxMs: number): Promise<void> {
  const start = performance.now();
  return new Promise((resolve) => {
    let last = performance.now();
    const observer = new MutationObserver(() => {
      last = performance.now();
    });
    observer.observe(el, { subtree: true, childList: true, attributes: true, characterData: true });
    const check = () => {
      const now = performance.now();
      if (now - last >= QUIET_MS || now - start >= maxMs) {
        observer.disconnect();
        resolve();
      } else window.setTimeout(check, 100);
    };
    window.setTimeout(check, 100);
  });
}

const dataUrl = (type: string, bytes: ArrayBuffer) => `data:${type};base64,${toBase64(new Uint8Array(bytes))}`;

export class PageRenderer {
  private readonly app: App;
  private readonly missing: string[] = [];
  private readonly outside = new Set<string>();

  constructor(app: App) {
    this.app = app;
  }

  /** `progress` gets the number of notes that are done. */
  async render(target: TFile | TFolder, progress: (done: number, total: number) => void): Promise<RenderedPage> {
    const files = notesIn(target);
    if (files.length === 0) throw new Error('no notes');
    const ids = new Map(files.map((file, i) => [file.path, `note-${i + 1}`]));
    const folder = target instanceof TFolder ? `${target.path}/` : '';

    // The host is in the document, because Mermaid and MathJax measure text. It
    // is outside the screen, with the width of the reading view.
    const host = document.body.createDiv();
    host.setCssStyles({ position: 'fixed', left: '-20000px', top: '0', width: '900px', height: 'auto' });
    const components: Component[] = [];
    const notes: PageNote[] = [];
    const fonts = new Set<string>();
    let variables = '';
    try {
      const views: HTMLElement[] = [];
      for (const [i, file] of files.entries()) {
        progress(i, files.length);
        const view = host.createDiv({
          cls: 'markdown-preview-view markdown-rendered node-insert-event is-readable-line-width allow-fold-headings allow-fold-lists show-indentation-guide show-properties',
        });
        const sizer = view.createDiv({ cls: 'markdown-preview-sizer markdown-preview-section' });
        sizer.createDiv({ cls: 'mod-header mod-ui' }).createDiv({ cls: 'inline-title', text: file.basename });
        const component = new Component();
        component.load();
        components.push(component);
        await MarkdownRenderer.render(this.app, await this.app.vault.cachedRead(file), sizer, file.path, component);
        views.push(view);
      }
      await settle(host, MAX_SETTLE_MS + files.length * SETTLE_MS_PER_NOTE);
      variables = this.variables(views[0]!);
      // The base CSS has no rule for each type of callout. Thus each callout gets its color.
      for (const callout of Array.from(host.querySelectorAll<HTMLElement>('.callout'))) {
        const color = getComputedStyle(callout).getPropertyValue('--callout-color').trim();
        if (color) callout.style.setProperty('--callout-color', color);
      }
      for (const [i, file] of files.entries()) {
        const view = views[i]!;
        const sizer = view.querySelector<HTMLElement>('.markdown-preview-sizer')!;
        wrapBlocks(sizer);
        this.addProperties(sizer, file);
        this.usedFonts(view, fonts);

        const copy = view.cloneNode(true) as HTMLElement;
        const id = ids.get(file.path)!;
        copy.id = id;
        copy.classList.add('snapshot-note');
        expandCallouts(copy);
        this.fixLinks(copy, file, ids);
        await this.inlineImages(copy);
        sanitize(copy);
        notes.push({ id, label: file.path.slice(folder.length).replace(/\.md$/, ''), html: copy.outerHTML });
      }
    } finally {
      for (const component of components) component.unload();
      host.remove();
    }
    progress(files.length, files.length);

    const title = target instanceof TFile ? target.basename : target.name;
    const body = pageBody(notes);
    const css = variables + BASE_CSS + (await this.collectCss(body, fonts));
    const html = pageDocument({
      title,
      notes,
      body,
      css,
      htmlAttrs: rootAttributes(document.documentElement),
      bodyAttrs: rootAttributes(document.body),
    });
    return { html, title, outside: [...this.outside].sort(), missing: this.missing };
  }

  /**
   * The values of all CSS variables: those of body, and those of the reading
   * view that are different. Thus the page has the colors, sizes and fonts of
   * the theme and the settings, without the CSS of Obsidian.
   */
  private variables(view: HTMLElement): string {
    const read = (el: Element) => {
      const style = getComputedStyle(el);
      const out = new Map<string, string>();
      for (let i = 0; i < style.length; i++) {
        const name = style[i]!;
        if (name.startsWith('--')) out.set(name, style.getPropertyValue(name).trim());
      }
      return out;
    };
    const body = read(document.body);
    const own = [...read(view)].filter(([name, value]) => body.get(name) !== value);
    return variablesRule('body', body) + variablesRule('.markdown-preview-view', own);
  }

  /** The properties as in the reading view. The key is a readonly input, because its CSS gives the space after the icon. */
  private addProperties(sizer: HTMLElement, file: TFile): void {
    const frontmatter = this.app.metadataCache.getFileCache(file)?.frontmatter;
    const header = sizer.querySelector('.mod-header');
    if (!frontmatter || !(header instanceof HTMLElement)) return;
    const keys = Object.keys(frontmatter).filter((key) => key !== 'position');
    if (keys.length === 0) return;
    const container = header.createDiv({ cls: 'metadata-container', attr: { 'data-property-count': keys.length } });
    container
      .createDiv({ cls: 'metadata-properties-heading' })
      .createDiv({ cls: 'metadata-properties-title', text: 'Properties' });
    const list = container.createDiv({ cls: 'metadata-content' }).createDiv({ cls: 'metadata-properties' });
    for (const key of keys) {
      const value: unknown = frontmatter[key];
      const many = Array.isArray(value);
      const type = key === 'tags' ? 'tags' : many ? 'multitext' : 'text';
      const row = list.createDiv({ cls: 'metadata-property', attr: { 'data-property-key': key } });
      const keyEl = row.createDiv({ cls: 'metadata-property-key' });
      setIcon(keyEl.createSpan({ cls: 'metadata-property-icon' }), type === 'tags' ? 'tags' : many ? 'list' : 'text');
      keyEl.createEl('input', {
        cls: 'metadata-property-key-input',
        type: 'text',
        attr: { value: key, tabindex: '-1' },
      });
      const valueEl = row.createDiv({ cls: 'metadata-property-value', attr: { 'data-property-type': type } });
      if (many) {
        const pills = valueEl.createDiv({ cls: 'multi-select-container' });
        for (const item of value as unknown[])
          pills
            .createDiv({ cls: 'multi-select-pill' })
            .createDiv({ cls: 'multi-select-pill-content' })
            .createSpan({ text: String(item) });
      } else valueEl.createDiv({ cls: 'metadata-input-longtext', text: value == null ? '' : String(value) });
    }
  }

  /** The font families that the page needs, until the first system font of each list. */
  private usedFonts(root: HTMLElement, fonts: Set<string>): void {
    for (const el of [root, ...Array.from(root.querySelectorAll('*'))]) {
      for (const name of getComputedStyle(el).fontFamily.split(',')) {
        const family = name.replace(/["']/g, '').trim().toLowerCase();
        if (SYSTEM_FONT.test(family)) break;
        fonts.add(family);
      }
    }
  }

  /**
   * A link to a note of the page becomes a label for its radio button. A link to
   * a different note becomes its text. External links open in a new tab.
   */
  private fixLinks(root: HTMLElement, file: TFile, ids: Map<string, string>): void {
    const destOf = (link: string) => this.app.metadataCache.getFirstLinkpathDest(getLinkpath(link), file.path);
    for (const a of Array.from(root.querySelectorAll('a'))) {
      if (a.classList.contains('internal-link')) {
        const dest = destOf(a.getAttribute('data-href') ?? a.getAttribute('href') ?? '');
        const id = dest && ids.get(dest.path);
        if (id) {
          const label = document.createElement('label');
          label.className = 'internal-link';
          label.htmlFor = `show-${id}`;
          label.append(...Array.from(a.childNodes));
          a.replaceWith(label);
        } else {
          const span = document.createElement('span');
          span.className = 'internal-link snapshot-outside';
          span.textContent = a.textContent;
          a.replaceWith(span);
        }
      } else if (a.classList.contains('tag')) {
        a.removeAttribute('href');
      } else if (!(a.getAttribute('href') ?? '').startsWith('#')) {
        a.setAttribute('target', '_blank');
        a.setAttribute('rel', 'noopener noreferrer');
      }
    }
    for (const embed of Array.from(root.querySelectorAll('.internal-embed.markdown-embed'))) {
      const dest = destOf(embed.getAttribute('src') ?? '');
      if (dest && !ids.has(dest.path)) this.outside.add(dest.path);
    }
  }

  /** A file of the vault (a resource path), or a picture from the internet. */
  private async readUrl(url: string): Promise<{ bytes: ArrayBuffer; type: string } | undefined> {
    try {
      if (isInternetUrl(url, location.origin)) {
        const answer = await requestUrl({ url, throw: false });
        if (answer.status >= 400) return undefined;
        return { bytes: answer.arrayBuffer, type: answer.headers['content-type']?.split(';')[0] ?? mimeOf(url) };
      }
      const answer = await fetch(url);
      if (!answer.ok) return undefined;
      return {
        bytes: await answer.arrayBuffer(),
        type: answer.headers.get('content-type')?.split(';')[0] || mimeOf(url),
      };
    } catch {
      return undefined;
    }
  }

  private async inlineImages(root: HTMLElement): Promise<void> {
    for (const img of Array.from(root.querySelectorAll('img'))) {
      const src = img.getAttribute('src') ?? '';
      if (src.startsWith('data:')) continue;
      const found = await this.readUrl(img.src || src);
      const type = found && (found.type === 'application/octet-stream' ? mimeOf(src) : found.type);
      if (!found || !type?.startsWith('image/')) {
        this.missing.push(src);
        img.remove();
        continue;
      }
      img.setAttribute('src', dataUrl(type, found.bytes));
      img.removeAttribute('srcset');
    }
  }

  /** The CSS rules of the document that match the page, with fonts and pictures as data: URLs. */
  private async collectCss(body: string, fonts: Set<string>): Promise<string> {
    const test = document.implementation.createHTMLDocument('');
    test.documentElement.className = document.documentElement.className;
    test.body.className = document.body.className;
    test.body.innerHTML = body;

    const matches = (selectorText: string): boolean =>
      splitSelectors(selectorText).some((selector) => {
        const simple = selector.replace(DYNAMIC_PSEUDO, '').trim() || '*';
        try {
          return test.querySelector(/[>+~]$/.test(simple) ? `${simple} *` : simple) !== null;
        } catch {
          return true;
        }
      });

    const rebase = (text: string, base: string) =>
      text.replace(/url\(\s*(["']?)([^"')]+)\1\s*\)/g, (whole, _q: string, url: string) => {
        if (url.startsWith('data:') || url.startsWith('#')) return whole;
        try {
          return `url("${new URL(url, base).href}")`;
        } catch {
          return 'none';
        }
      });

    /**
     * The script cannot read the rules of a sheet from a different host, for
     * example the web fonts of a theme. Thus the device gets its text and parses it.
     */
    const rulesOf = async (sheet: CSSStyleSheet): Promise<CSSRuleList | null> => {
      try {
        return sheet.cssRules;
      } catch {
        if (!sheet.href) return null;
        const found = await this.readUrl(sheet.href);
        if (!found) {
          this.missing.push(sheet.href);
          return null;
        }
        const parsed = new CSSStyleSheet();
        parsed.replaceSync(new TextDecoder().decode(found.bytes));
        return parsed.cssRules;
      }
    };

    const keep = async (rules: CSSRuleList, base: string): Promise<string> => {
      let out = '';
      for (const rule of Array.from(rules)) {
        if (rule instanceof CSSStyleRule) {
          if (matches(rule.selectorText)) out += rebase(rule.cssText, base);
        } else if (rule instanceof CSSFontFaceRule) {
          const family = rule.style.getPropertyValue('font-family').replace(/["']/g, '').trim().toLowerCase();
          if (fonts.has(family)) out += rebase(rule.cssText, base);
        } else if (rule instanceof CSSImportRule) {
          const inner = rule.styleSheet && (await rulesOf(rule.styleSheet));
          if (inner) out += await keep(inner, rule.styleSheet?.href ?? base);
        } else if ('cssRules' in rule && !(rule instanceof CSSKeyframesRule)) {
          const inner = await keep((rule as CSSGroupingRule).cssRules, base);
          if (inner) out += `${rule.cssText.slice(0, rule.cssText.indexOf('{'))}{${inner}}`;
        } else {
          out += rebase(rule.cssText, base);
        }
      }
      return out;
    };

    let css = '';
    for (const sheet of Array.from(document.styleSheets)) {
      if (sheet.disabled || isAppSheet(sheet.href, location.origin)) continue;
      const rules = await rulesOf(sheet);
      if (!rules) continue;
      const inner = await keep(rules, sheet.href ?? location.href);
      const media = sheet.media.mediaText;
      css += media && media !== 'all' ? `@media ${media}{${inner}}` : inner;
    }

    // Each URL becomes a data: URL. A font or a picture that cannot be read stays out.
    const urls = new Set(Array.from(css.matchAll(/url\("([^"]+)"\)/g), (m) => m[1] ?? ''));
    for (const url of urls) {
      if (url.startsWith('data:')) continue;
      const found = await this.readUrl(url);
      let replacement = 'none';
      if (found) {
        const type = found.type === 'application/octet-stream' ? mimeOf(url) : found.type;
        replacement = `url("${dataUrl(type, found.bytes)}")`;
      } else this.missing.push(url);
      css = css.split(`url("${url}")`).join(replacement);
    }
    return css;
  }
}
