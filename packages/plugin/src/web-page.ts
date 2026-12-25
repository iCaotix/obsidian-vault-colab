import type { OwnSnapshotInfo, SnapshotShare } from '@vault-collab/shared';

// The HTML document of a web page (docs/design/web-pages.md, The bundle). This
// part uses only the DOM, and not Obsidian. The renderer in
// obsidian/render.ts gives it the rendered notes and the CSS.

/** A web page whose key is only on this device. The device gives the key to the service, and forgets it. */
export interface WebPageEntry {
  key: string;
  /** The service URL and the username of the login that made it. */
  service: string;
  username: string;
  title: string;
  created_at: string;
}

/** One note of the page, after its rendering. */
export interface PageNote {
  /** For example `note-1`. */
  id: string;
  /** The path in the list of notes, without `.md`. A `/` separates the folders. */
  label: string;
  /** The outer HTML of its `.markdown-preview-view`. */
  html: string;
}

const REMOVED_TAGS = ['script', 'iframe', 'object', 'embed', 'form', 'link', 'meta', 'base', 'frame', 'frameset'];
const URL_ATTRIBUTES = ['src', 'href', 'xlink:href', 'srcset', 'action', 'formaction', 'poster', 'background', 'data'];

export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

export function mimeOf(path: string): string {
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

/** Splits a selector list at the commas of the top level. */
export function splitSelectors(list: string): string[] {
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

/**
 * The reading view puts each block into a div with the class el-<tag>. Themes
 * use these divs, for example Minimal for the line width. The renderer does not
 * make them.
 */
export function wrapBlocks(sizer: HTMLElement): void {
  for (const child of Array.from(sizer.children)) {
    if (child.classList.contains('mod-header')) continue;
    const wrapper = sizer.ownerDocument.createElement('div');
    wrapper.className = `el-${child.tagName.toLowerCase()}`;
    if (child.classList.contains('frontmatter')) wrapper.classList.add('mod-frontmatter', 'mod-ui');
    if (child.classList.contains('footnotes')) wrapper.classList.add('mod-footnotes');
    child.replaceWith(wrapper);
    wrapper.append(child);
  }
}

/** The page has no scripts. Thus a folded callout shows its content, and has no fold arrow. */
export function expandCallouts(root: HTMLElement): void {
  for (const callout of Array.from(root.querySelectorAll('.callout.is-collapsible'))) {
    callout.classList.remove('is-collapsed', 'is-collapsible');
    for (const fold of Array.from(callout.querySelectorAll(':scope > .callout-title > .callout-fold'))) fold.remove();
    callout.querySelector<HTMLElement>(':scope > .callout-content')?.style.removeProperty('display');
  }
}

/**
 * Removes the parts that can run code, send data or load from other hosts. The
 * renderer of Obsidian already removes scripts and event attributes. This is a
 * second layer. The sandbox of the viewer is the protection that counts.
 */
export function sanitize(root: HTMLElement): void {
  for (const el of Array.from(root.querySelectorAll(REMOVED_TAGS.join(',')))) el.remove();
  for (const el of Array.from(root.querySelectorAll('button.copy-code-button'))) el.remove();
  for (const el of [root, ...Array.from(root.querySelectorAll('*'))]) {
    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase();
      const value = attr.value.trim();
      if (name.startsWith('on') || name === 'contenteditable') {
        el.removeAttribute(attr.name);
      } else if (URL_ATTRIBUTES.includes(name)) {
        const ok =
          name === 'src' || name === 'srcset' ? /^data:image\//i.test(value) : /^(#|https:|mailto:)/i.test(value);
        if (!ok) el.removeAttribute(attr.name);
      } else if (name === 'style' && /url\(/i.test(value) && !/url\(\s*["']?data:/i.test(value)) {
        el.setAttribute('style', value.replace(/url\([^)]*\)/gi, 'none'));
      }
    }
    if (el.tagName === 'INPUT')
      el.setAttribute((el as HTMLInputElement).type === 'checkbox' ? 'disabled' : 'readonly', '');
  }
}

/** A sheet of Obsidian itself: a page never contains its rules. Themes, snippets and plugins have their CSS in `<style>` elements. */
export const isAppSheet = (href: string | null, origin: string): boolean => href?.startsWith(`${origin}/`) === true;

/**
 * A URL that is not on the host of the app, thus `requestUrl` reads it. On Android the files of the
 * vault are at http://localhost, and only the WebView can read them, thus `fetch` reads them.
 */
export const isInternetUrl = (url: string, origin: string): boolean =>
  /^https?:/i.test(url) && !url.startsWith(`${origin}/`);

/** One rule with CSS variables. A value that could end the rule or the style element stays out. */
export function variablesRule(selector: string, variables: Iterable<[string, string]>): string {
  const lines = [...variables]
    .filter(([, value]) => value !== '' && !/[{}<]/.test(value))
    .map(([n, v]) => `${n}: ${v};`);
  return lines.length > 0 ? `${selector} { ${lines.join(' ')} }\n` : '';
}

/** The class and style attributes of `html` or `body`, because themes and settings use them. */
export function rootAttributes(el: HTMLElement): string {
  const parts: string[] = [];
  const cls = Array.from(el.classList).filter((c) => !['is-focused', 'is-hidden-frameless'].includes(c));
  if (cls.length) parts.push(`class="${escapeHtml(cls.join(' '))}"`);
  const style = el.getAttribute('style');
  if (style) parts.push(`style="${escapeHtml(style)}"`);
  return parts.join(' ');
}

interface NavFolder {
  folders: Map<string, NavFolder>;
  notes: { id: string; name: string }[];
}

const byName = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });

/**
 * The list of notes as a tree, in the order of the file explorer: the folders,
 * then the notes. `<details>` opens and closes a folder without a script. Only
 * the folders of the first note are open, because the page shows that note.
 */
function navTree(notes: PageNote[]): string {
  const root: NavFolder = { folders: new Map(), notes: [] };
  for (const { id, label } of notes) {
    const names = label.split('/');
    const name = names.pop()!;
    let folder = root;
    for (const part of names) {
      let next = folder.folders.get(part);
      if (!next) {
        next = { folders: new Map(), notes: [] };
        folder.folders.set(part, next);
      }
      folder = next;
    }
    folder.notes.push({ id, name });
  }
  const first = notes[0]?.id;
  const holdsFirst = (folder: NavFolder): boolean =>
    folder.notes.some((n) => n.id === first) || [...folder.folders.values()].some(holdsFirst);
  const html = (folder: NavFolder): string =>
    [...folder.folders]
      .sort(([a], [b]) => byName(a, b))
      .map(
        ([name, child]) =>
          `<details class="tree-item nav-folder"${holdsFirst(child) ? ' open' : ''}><summary class="tree-item-self nav-folder-title"><div class="tree-item-icon collapse-icon"></div><div class="tree-item-inner nav-folder-title-content">${escapeHtml(name)}</div></summary><div class="tree-item-children nav-folder-children">${html(child)}</div></details>`,
      )
      .join('') +
    folder.notes
      .sort((a, b) => byName(a.name, b.name))
      .map(
        ({ id, name }) =>
          `<div class="tree-item nav-file"><label class="tree-item-self nav-file-title" for="show-${id}"><div class="tree-item-inner nav-file-title-content">${escapeHtml(name)}</div></label></div>`,
      )
      .join('');
  return html(root);
}

/** The structure of the workspace around the notes, as in the reading view. */
export function pageBody(notes: PageNote[]): string {
  const nav =
    notes.length > 1 ? `<nav class="snapshot-nav"><div class="nav-files-container">${navTree(notes)}</div></nav>` : '';
  // Radio buttons and labels, not links to "#note-2". Thus the navigation needs
  // no script, and does not depend on how a browser handles anchors in a
  // sandboxed frame.
  const radios = notes
    .map(
      (n, i) =>
        `<input type="radio" name="snapshot-note" class="snapshot-radio" id="show-${n.id}" hidden${i === 0 ? ' checked' : ''}>`,
    )
    .join('');
  return `${radios}<div class="app-container"><div class="horizontal-main-container"><div class="workspace">${nav}<div class="workspace-split mod-vertical mod-root"><div class="workspace-leaf mod-active"><div class="workspace-leaf-content" data-type="markdown" data-mode="preview"><div class="view-content"><div class="markdown-reading-view">${notes.map((n) => n.html).join('')}</div></div></div></div></div></div></div></div>`;
}

/**
 * The CSS that shows the note of the selected radio button, and marks its row in
 * the list. A link can select a note in a closed folder. Then the folder has the mark.
 */
function layoutCss(notes: PageNote[]): string {
  const shown = notes
    .map(
      ({ id }) =>
        `#show-${id}:checked ~ .app-container #${id} { display: block !important; }\n` +
        `#show-${id}:checked ~ .app-container label[for="show-${id}"] { background-color: var(--nav-item-background-active); color: var(--nav-item-color-active); }\n` +
        `#show-${id}:checked ~ .app-container .nav-folder:not([open]):has(label[for="show-${id}"]) > .nav-folder-title { background-color: var(--nav-item-background-active); color: var(--nav-item-color-active); }`,
    )
    .join('\n');
  return `
.snapshot-note { display: none !important; }
${shown}
`;
}

/** The full document, without scripts. `body` is the result of pageBody. */
export function pageDocument(o: {
  title: string;
  notes: PageNote[];
  body: string;
  css: string;
  htmlAttrs: string;
  bodyAttrs: string;
}): string {
  // `</style` in the CSS of a theme would end the element.
  const css = o.css.replace(/<\/style/gi, '<\\/style');
  return `<!DOCTYPE html>\n<html ${o.htmlAttrs}><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(o.title)}</title><style>${css}</style><style>${layoutCss(o.notes)}</style></head><body ${o.bodyAttrs}>${o.body}</body></html>\n`;
}

/**
 * The entries whose key goes to the service, and the entries that this device
 * can forget: the service has their key, or the page of this login is deleted.
 */
export function localWebPages(
  pages: readonly OwnSnapshotInfo[],
  local: Readonly<Record<string, WebPageEntry>>,
  login: { service: string; username: string },
): { send: string[]; forget: string[] } {
  const byId = new Map(pages.map((p) => [p.id, p]));
  const send: string[] = [];
  const forget: string[] = [];
  for (const [id, e] of Object.entries(local)) {
    const page = byId.get(id);
    if (page && !page.share) send.push(id);
    else if (page || (e.service === login.service && e.username === login.username)) forget.push(id);
  }
  return { send, forget };
}

/** The title of a page: the name of its note or folder. */
export const webPageTitle = (path: string): string => (path.split('/').pop() ?? path).replace(/\.md$/, '');

/**
 * The pages of a vault with a new path after `renames`, the oldest rename first.
 * Obsidian also reports each file and folder below a renamed folder.
 */
export function movedWebPages(
  pages: readonly OwnSnapshotInfo[],
  renames: readonly (readonly [string, string])[],
  vaultId: number | null,
): { id: string; share: SnapshotShare }[] {
  return pages.flatMap(({ id, share }) => {
    if (!share || share.path === null || share.vault_id !== vaultId) return [];
    const path = renames.reduce((at, [from, to]) => (at === from ? to : at), share.path);
    return path === share.path ? [] : [{ id, share: { ...share, path, title: webPageTitle(path) } }];
  });
}
