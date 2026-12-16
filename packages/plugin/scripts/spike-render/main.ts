// A test for "Share as web page" (docs/web-page-plan.md, step 0). It is a plugin of its
// own and is not part of Vault Colab. It renders notes with the renderer of the reading
// view, collects the CSS that they use, and writes one HTML file without scripts.
// run.ts in the same folder builds and installs it.
import {
  Component,
  getLinkpath,
  MarkdownRenderer,
  type Menu,
  Notice,
  Plugin,
  requestUrl,
  setIcon,
  type TAbstractFile,
  TFile,
  TFolder,
} from 'obsidian';

export interface Stats {
  notes: number;
  renderMs: number;
  settleMs: number[];
  cssRules: number;
  cssRulesKept: number;
  cssBytes: number;
  cssSheetsUnreadable: number;
  fontBytes: number;
  imageBytes: number;
  htmlBytes: number;
  /** Elements and attributes that the sanitizer removed. */
  removed: Record<string, number>;
  /** Notes that are embedded but are not in the snapshot. */
  outside: string[];
  /** Pictures and fonts that could not be read. */
  missing: string[];
}

export interface Snapshot {
  html: string;
  viewer: string;
  stats: Stats;
}

const QUIET_MS = 400;
const MAX_SETTLE_MS = 10_000;
const REMOVED_TAGS = ['script', 'iframe', 'object', 'embed', 'form', 'link', 'meta', 'base', 'frame', 'frameset'];
const URL_ATTRIBUTES = ['src', 'href', 'xlink:href', 'srcset', 'action', 'formaction', 'poster', 'background', 'data'];
const DYNAMIC_PSEUDO =
  /::?(?:before|after|marker|placeholder|selection|first-line|first-letter|backdrop|file-selector-button|cue|-webkit-[\w-]+|-moz-[\w-]+)(?:\([^)]*\))?|:(?:hover|focus|focus-visible|focus-within|active|visited|target|link|any-link|checked|disabled|enabled|placeholder-shown|indeterminate)\b/g;

/** Resolves when the element did not change for QUIET_MS, or after MAX_SETTLE_MS. */
function settle(el: HTMLElement): Promise<number> {
  const start = performance.now();
  return new Promise((resolve) => {
    let last = performance.now();
    const observer = new MutationObserver(() => {
      last = performance.now();
    });
    observer.observe(el, { subtree: true, childList: true, attributes: true, characterData: true });
    const check = () => {
      const now = performance.now();
      if (now - last >= QUIET_MS || now - start >= MAX_SETTLE_MS) {
        observer.disconnect();
        resolve(Math.round(now - start));
      } else window.setTimeout(check, 100);
    };
    window.setTimeout(check, 100);
  });
}

function mimeOf(path: string): string {
  const ext = path.split(/[?#]/)[0]?.split('.').pop()?.toLowerCase() ?? '';
  const types: Record<string, string> = {
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    gif: 'image/gif',
    webp: 'image/webp',
    svg: 'image/svg+xml',
    avif: 'image/avif',
    bmp: 'image/bmp',
    woff: 'font/woff',
    woff2: 'font/woff2',
    ttf: 'font/ttf',
    otf: 'font/otf',
  };
  return types[ext] ?? 'application/octet-stream';
}

function toBase64(bytes: ArrayBuffer): string {
  const all = new Uint8Array(bytes);
  let text = '';
  for (let i = 0; i < all.length; i += 0x8000) text += String.fromCharCode(...all.subarray(i, i + 0x8000));
  return btoa(text);
}

/** Splits a selector list at the top-level commas. */
function splitSelectors(list: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let current = '';
  for (const char of list) {
    if (char === '(' || char === '[') depth++;
    else if (char === ')' || char === ']') depth--;
    if (char === ',' && depth === 0) {
      out.push(current);
      current = '';
    } else current += char;
  }
  out.push(current);
  return out.map((s) => s.trim()).filter(Boolean);
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

export default class RenderSpike extends Plugin {
  override async onload() {
    this.addCommand({
      id: 'current-note',
      name: 'Share the current note as a web page (test)',
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (file?.extension !== 'md') return false;
        if (!checking) void this.writeOut(file);
        return true;
      },
    });
    this.registerEvent(
      this.app.workspace.on('file-menu', (menu: Menu, file: TAbstractFile) => {
        if (file instanceof TFolder || (file instanceof TFile && file.extension === 'md'))
          menu.addItem((item) =>
            item
              .setTitle('Share as web page (test)')
              .setIcon('globe')
              .onClick(() => void this.writeOut(file)),
          );
      }),
    );
  }

  /** Writes the two files into the folder of this plugin, and shows the stats. */
  private async writeOut(target: TFile | TFolder): Promise<void> {
    const notice = new Notice('Rendering…', 0);
    try {
      const { html, viewer, stats } = await this.snapshot(target.path);
      const out = `${this.manifest.dir}/out`;
      if (!(await this.app.vault.adapter.exists(out))) await this.app.vault.adapter.mkdir(out);
      const name = target.name.replace(/\.md$/, '').replace(/[^\w.-]+/g, '_');
      await this.app.vault.adapter.write(`${out}/${name}.html`, html);
      await this.app.vault.adapter.write(`${out}/${name}.viewer.html`, viewer);
      await this.app.vault.adapter.write(`${out}/${name}.json`, JSON.stringify(stats, null, 2));
      notice.setMessage(
        `Snapshot: ${stats.notes} notes, ${Math.round(stats.htmlBytes / 1024)} KiB, CSS ${Math.round(stats.cssBytes / 1024)} KiB. In ${out}`,
      );
      window.setTimeout(() => notice.hide(), 8000);
    } catch (e) {
      notice.setMessage(`Snapshot failed: ${e instanceof Error ? e.message : String(e)}`);
      window.setTimeout(() => notice.hide(), 8000);
    }
  }

  /** Renders a note, or all the Markdown notes in a folder and its subfolders. */
  async snapshot(path: string): Promise<Snapshot> {
    const target = this.app.vault.getAbstractFileByPath(path);
    const files: TFile[] = [];
    if (target instanceof TFile) files.push(target);
    else if (target instanceof TFolder) {
      const walk = (folder: TFolder) => {
        for (const child of folder.children) {
          if (child instanceof TFolder) walk(child);
          else if (child instanceof TFile && child.extension === 'md') files.push(child);
        }
      };
      walk(target);
      files.sort((a, b) => a.path.localeCompare(b.path));
    } else throw new Error(`No note or folder at ${path}`);
    if (files.length === 0) throw new Error('The folder contains no notes.');

    const stats: Stats = {
      notes: files.length,
      renderMs: 0,
      settleMs: [],
      cssRules: 0,
      cssRulesKept: 0,
      cssBytes: 0,
      cssSheetsUnreadable: 0,
      fontBytes: 0,
      imageBytes: 0,
      htmlBytes: 0,
      removed: {},
      outside: [],
      missing: [],
    };
    const ids = new Map(files.map((file, i) => [file.path, `note-${i + 1}`]));
    const start = performance.now();

    // The host is in the document, because Mermaid and MathJax measure text. It is
    // outside the screen, with the width of the reading view.
    const host = document.body.createDiv();
    host.setCssStyles({ position: 'fixed', left: '-20000px', top: '0', width: '900px', height: 'auto' });
    const components: Component[] = [];
    const sections: string[] = [];
    const fonts = new Set<string>();
    try {
      for (const file of files) {
        const view = host.createDiv({
          cls: 'markdown-preview-view markdown-rendered node-insert-event is-readable-line-width allow-fold-headings allow-fold-lists show-indentation-guide show-properties',
        });
        const sizer = view.createDiv({ cls: 'markdown-preview-sizer markdown-preview-section' });
        sizer.createDiv({ cls: 'mod-header mod-ui' }).createDiv({ cls: 'inline-title', text: file.basename });
        const component = new Component();
        component.load();
        components.push(component);
        const text = await this.app.vault.cachedRead(file);
        await MarkdownRenderer.render(this.app, text, sizer, file.path, component);
        stats.settleMs.push(await settle(sizer));
        this.wrapBlocks(sizer);
        this.addProperties(sizer, file);
        this.usedFonts(view, fonts);

        const copy = view.cloneNode(true) as HTMLElement;
        copy.id = ids.get(file.path) ?? '';
        copy.classList.add('snapshot-note');
        this.expandCallouts(copy);
        await this.fixLinks(copy, file, ids, stats);
        await this.inlineImages(copy, stats);
        this.sanitize(copy, stats);
        sections.push(copy.outerHTML);
      }
    } finally {
      for (const component of components) component.unload();
      host.remove();
    }
    stats.renderMs = Math.round(performance.now() - start);

    const title = target instanceof TFile ? target.basename : target.name;
    const nav =
      files.length > 1
        ? `<nav class="snapshot-nav"><div class="nav-files-container">${files
            .map(
              (file) =>
                `<div class="tree-item nav-file"><label class="tree-item-self nav-file-title" for="show-${ids.get(file.path)}"><div class="tree-item-inner nav-file-title-content">${escapeHtml(
                  file.path.slice(target instanceof TFolder ? target.path.length + 1 : 0).replace(/\.md$/, ''),
                )}</div></label></div>`,
            )
            .join('')}</div></nav>`
        : '';
    // The navigation uses radio buttons and labels, not links to "#note-2". Thus it does not
    // depend on how a browser handles anchors in a sandboxed frame, and needs no script.
    const radios = files
      .map(
        (file, i) =>
          `<input type="radio" name="snapshot-note" class="snapshot-radio" id="show-${ids.get(file.path)}" hidden${i === 0 ? ' checked' : ''}>`,
      )
      .join('');
    const body = `${radios}<div class="app-container"><div class="horizontal-main-container"><div class="workspace">${nav}<div class="workspace-split mod-vertical mod-root"><div class="workspace-leaf mod-active"><div class="workspace-leaf-content" data-type="markdown" data-mode="preview"><div class="view-content"><div class="markdown-reading-view">${sections.join('')}</div></div></div></div></div></div></div></div>`;

    const htmlAttrs = this.rootAttributes(document.documentElement);
    const bodyAttrs = this.rootAttributes(document.body);
    const css = await this.collectCss(body, fonts, stats);
    const layout = `
.snapshot-note { display: none !important; }
${files
  .map((file) => {
    const id = ids.get(file.path);
    return `#show-${id}:checked ~ .app-container #${id} { display: block !important; }
#show-${id}:checked ~ .app-container label[for="show-${id}"] { background-color: var(--nav-item-background-active); color: var(--nav-item-color-active); }`;
  })
  .join('\n')}
label.internal-link { cursor: pointer; }
.multi-select-pill-content { margin-inline-end: var(--pill-padding-x); }
.markdown-reading-view { height: 100%; }
.snapshot-nav { width: 260px; flex: none; overflow-y: auto; padding: 8px; background: var(--background-secondary); border-right: 1px solid var(--divider-color); }
.snapshot-nav .nav-file-title { cursor: pointer; }
.workspace { display: flex; }
.workspace-split.mod-root { flex: 1; min-width: 0; }
`;
    const html = `<!DOCTYPE html>\n<html ${htmlAttrs}><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(title)}</title><style>${css}</style><style>${layout}</style></head><body ${bodyAttrs}>${body}</body></html>\n`;
    stats.htmlBytes = new TextEncoder().encode(html).length;

    // The viewer of the service: the snapshot in a frame without scripts, forms and
    // same-origin access. The frame gets a blob: URL and not srcdoc, because a link to
    // "#note-2" in a srcdoc frame goes to the address of the viewer. A blob document
    // gets the CSP of the viewer.
    const script =
      "const s=document.getElementById('snapshot');document.querySelector('iframe').src=URL.createObjectURL(new Blob([s.value],{type:'text/html'}));s.remove();";
    const hash = toBase64(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(script)));
    const viewer = `<!DOCTYPE html>\n<html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'sha256-${hash}'; style-src 'unsafe-inline'; img-src data:; font-src data:; frame-src blob:"><meta name="referrer" content="no-referrer"><title>${escapeHtml(title)}</title><style>html,body{margin:0;height:100%}iframe{border:0;width:100%;height:100%;display:block}</style></head><body><iframe sandbox="allow-popups allow-popups-to-escape-sandbox"></iframe><textarea id="snapshot" hidden>${escapeHtml(html)}</textarea><script>${script}</script></body></html>\n`;
    return { html, viewer, stats };
  }

  /**
   * The reading view puts each block into a div with the class el-<tag>. Themes use these
   * divs, for example Minimal for the line width. The renderer does not make them.
   */
  private wrapBlocks(sizer: HTMLElement): void {
    for (const child of Array.from(sizer.children)) {
      if (child.classList.contains('mod-header')) continue;
      const tag = child.tagName.toLowerCase();
      const wrapper = document.createElement('div');
      wrapper.className = `el-${tag}`;
      if (child.classList.contains('frontmatter')) wrapper.classList.add('mod-frontmatter', 'mod-ui');
      if (child.classList.contains('footnotes')) wrapper.classList.add('mod-footnotes');
      child.replaceWith(wrapper);
      wrapper.append(child);
    }
  }

  /** The page has no scripts. Thus a folded callout shows its content, and has no fold arrow. */
  private expandCallouts(root: HTMLElement): void {
    for (const callout of Array.from(root.querySelectorAll('.callout.is-collapsible'))) {
      callout.classList.remove('is-collapsed', 'is-collapsible');
      for (const fold of Array.from(callout.querySelectorAll(':scope > .callout-title > .callout-fold'))) fold.remove();
      const content = callout.querySelector(':scope > .callout-content');
      if (content instanceof HTMLElement) content.style.removeProperty('display');
    }
  }

  /** The properties as in the reading view, without the inputs. */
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

  /**
   * The font families that the snapshot needs. A family after a system font, for example
   * after ui-sans-serif, is only a fallback, and the browser of the reader has a system font.
   */
  private usedFonts(root: HTMLElement, fonts: Set<string>): void {
    const system = /^(ui-sans-serif|ui-serif|ui-monospace|ui-rounded|system-ui|-apple-system)$/;
    for (const el of [root, ...Array.from(root.querySelectorAll('*'))]) {
      for (const name of getComputedStyle(el).fontFamily.split(',')) {
        const family = name.replace(/["']/g, '').trim().toLowerCase();
        if (system.test(family)) break;
        fonts.add(family);
      }
    }
  }

  /** The class and style attributes, because themes and settings use them. */
  private rootAttributes(el: HTMLElement): string {
    const parts: string[] = [];
    const cls = Array.from(el.classList).filter((c) => !['is-focused', 'is-hidden-frameless'].includes(c));
    if (cls.length) parts.push(`class="${escapeHtml(cls.join(' '))}"`);
    const style = el.getAttribute('style');
    if (style) parts.push(`style="${escapeHtml(style)}"`);
    return parts.join(' ');
  }

  private async fixLinks(root: HTMLElement, file: TFile, ids: Map<string, string>, stats: Stats): Promise<void> {
    for (const a of Array.from(root.querySelectorAll('a'))) {
      if (a.classList.contains('internal-link')) {
        const href = a.getAttribute('data-href') ?? a.getAttribute('href') ?? '';
        const dest = this.app.metadataCache.getFirstLinkpathDest(getLinkpath(href), file.path);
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
      } else {
        a.setAttribute('target', '_blank');
        a.setAttribute('rel', 'noopener noreferrer');
      }
    }
    for (const embed of Array.from(root.querySelectorAll('.internal-embed.markdown-embed'))) {
      const src = embed.getAttribute('src') ?? '';
      const dest = this.app.metadataCache.getFirstLinkpathDest(getLinkpath(src), file.path);
      if (dest && !ids.has(dest.path) && !stats.outside.includes(dest.path)) stats.outside.push(dest.path);
    }
  }

  private async readUrl(url: string): Promise<{ bytes: ArrayBuffer; type: string } | undefined> {
    try {
      if (/^https?:/i.test(url)) {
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

  private async inlineImages(root: HTMLElement, stats: Stats): Promise<void> {
    for (const img of Array.from(root.querySelectorAll('img'))) {
      const src = img.getAttribute('src') ?? '';
      if (src.startsWith('data:')) continue;
      const found = await this.readUrl(img.src || src);
      if (!found) {
        stats.missing.push(src);
        img.remove();
        continue;
      }
      stats.imageBytes += found.bytes.byteLength;
      img.setAttribute('src', `data:${found.type};base64,${toBase64(found.bytes)}`);
      img.removeAttribute('srcset');
    }
  }

  private sanitize(root: HTMLElement, stats: Stats): void {
    const count = (what: string) => {
      stats.removed[what] = (stats.removed[what] ?? 0) + 1;
    };
    for (const el of Array.from(root.querySelectorAll(REMOVED_TAGS.join(',')))) {
      count(el.tagName.toLowerCase());
      el.remove();
    }
    for (const el of Array.from(root.querySelectorAll('button.copy-code-button'))) el.remove();
    for (const el of [root, ...Array.from(root.querySelectorAll('*'))]) {
      for (const attr of Array.from(el.attributes)) {
        const name = attr.name.toLowerCase();
        const value = attr.value.trim();
        if (name.startsWith('on') || name === 'contenteditable') {
          count(`@${name}`);
          el.removeAttribute(attr.name);
        } else if (URL_ATTRIBUTES.includes(name)) {
          const ok =
            name === 'src' || name === 'srcset' ? /^data:image\//i.test(value) : /^(#|https?:|mailto:)/i.test(value);
          // An embed keeps its link text in "src". Without the attribute, nothing changes.
          if (!ok) {
            if (!(name === 'src' && el.tagName !== 'IMG')) count(`@${name}`);
            el.removeAttribute(attr.name);
          }
        } else if (name === 'style' && /url\(/i.test(value) && !/url\(\s*["']?data:/i.test(value)) {
          count('@style url');
          el.setAttribute('style', value.replace(/url\([^)]*\)/gi, 'none'));
        }
      }
      if (el instanceof HTMLInputElement) el.setAttribute(el.type === 'checkbox' ? 'disabled' : 'readonly', '');
    }
  }

  /** The CSS rules of the document that match the snapshot, with fonts and pictures inlined. */
  private async collectCss(body: string, fonts: Set<string>, stats: Stats): Promise<string> {
    const test = document.implementation.createHTMLDocument('');
    test.documentElement.className = document.documentElement.className;
    test.body.className = document.body.className;
    test.body.innerHTML = body;

    const matches = (selectorText: string): boolean =>
      splitSelectors(selectorText).some((selector) => {
        const simple = selector.replace(DYNAMIC_PSEUDO, '').trim() || '*';
        try {
          return (
            test.querySelector(
              simple.endsWith('>') || simple.endsWith('+') || simple.endsWith('~') ? `${simple} *` : simple,
            ) !== null
          );
        } catch {
          return true;
        }
      });

    const keep = (rules: CSSRuleList, base: string): string => {
      let out = '';
      for (const rule of Array.from(rules)) {
        stats.cssRules++;
        if (rule instanceof CSSStyleRule) {
          if (!matches(rule.selectorText)) continue;
          out += rebase(rule.cssText, base);
          stats.cssRulesKept++;
        } else if (rule instanceof CSSFontFaceRule) {
          const family = rule.style.getPropertyValue('font-family').replace(/["']/g, '').trim().toLowerCase();
          if (!fonts.has(family)) continue;
          out += rebase(rule.cssText, base);
          stats.cssRulesKept++;
        } else if (rule instanceof CSSImportRule) {
          if (rule.styleSheet) out += keep(rule.styleSheet.cssRules, rule.styleSheet.href ?? base);
        } else if ('cssRules' in rule && !(rule instanceof CSSKeyframesRule)) {
          const inner = keep((rule as CSSGroupingRule).cssRules, base);
          if (inner) {
            out += `${rule.cssText.slice(0, rule.cssText.indexOf('{'))}{${inner}}`;
            stats.cssRulesKept++;
          }
        } else {
          out += rebase(rule.cssText, base);
          stats.cssRulesKept++;
        }
      }
      return out;
    };
    const rebase = (text: string, base: string) =>
      text.replace(/url\(\s*(["']?)([^"')]+)\1\s*\)/g, (whole, _q: string, url: string) => {
        if (url.startsWith('data:') || url.startsWith('#')) return whole;
        try {
          return `url("${new URL(url, base).href}")`;
        } catch {
          return 'none';
        }
      });

    let css = '';
    for (const sheet of Array.from(document.styleSheets)) {
      if (sheet.disabled) continue;
      let rules: CSSRuleList;
      try {
        rules = sheet.cssRules;
      } catch {
        stats.cssSheetsUnreadable++;
        continue;
      }
      const inner = keep(rules, sheet.href ?? location.href);
      const media = sheet.media.mediaText;
      css += media && media !== 'all' ? `@media ${media}{${inner}}` : inner;
    }

    // Inline each URL. A font that cannot be read stays out.
    const urls = Array.from(new Set(Array.from(css.matchAll(/url\("([^"]+)"\)/g), (m) => m[1] ?? '')));
    for (const url of urls) {
      if (url.startsWith('data:')) continue;
      const found = await this.readUrl(url);
      let replacement = 'none';
      if (found) {
        const type = found.type === 'application/octet-stream' ? mimeOf(url) : found.type;
        replacement = `url("data:${type};base64,${toBase64(found.bytes)}")`;
        if (type.startsWith('font/') || /\.(woff2?|ttf|otf)/.test(url)) stats.fontBytes += found.bytes.byteLength;
        else stats.imageBytes += found.bytes.byteLength;
      } else stats.missing.push(url);
      css = css.split(`url("${url}")`).join(replacement);
    }
    stats.cssBytes = new TextEncoder().encode(css).length;
    return css;
  }
}
