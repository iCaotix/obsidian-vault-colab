// @ts-check

// Elements and the values the pages show. Plain DOM, no libraries; every
// value goes in through textContent.

/**
 * An element of the page by its id, of the kind given; a missing one throws, so a renamed id shows at once.
 * @template {HTMLElement} [T=HTMLElement]
 * @param {string} id
 * @param {new () => T} [kind]
 * @returns {T}
 */
export function $(id, kind) {
  const node = document.getElementById(id);
  if (!node || !(node instanceof (kind ?? HTMLElement))) throw new Error(`#${id} is missing from the page`);
  return /** @type {T} */ (node);
}

/** @typedef {Node | string | number | null | undefined | false} Child */

/**
 * An element with attributes, a click handler and children; text goes in as text.
 * @template {keyof HTMLElementTagNameMap} K
 * @param {K} tag
 * @param {Record<string, string | ((e: Event) => unknown)>} [props] attributes, and `onclick`
 * @param {Child[]} children
 * @returns {HTMLElementTagNameMap[K]}
 */
export function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (typeof v === 'function') {
      if (k === 'onclick') node.addEventListener('click', v);
    } else if (k === 'class') node.className = v;
    else node.setAttribute(k, v);
  }
  for (const c of children) {
    if (c === null || c === undefined || c === false) continue;
    node.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return node;
}

/** @param {string | null | undefined} iso */
export const when = (iso) => (iso ? new Date(iso).toLocaleString() : '');

/** @param {number | null | undefined} bytes */
export const size = (bytes) => {
  if (bytes == null) return '';
  return bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(2)} GiB` : `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
};

/** @param {number | null | undefined} bytes */
export const mib = (bytes) => (bytes == null ? '' : `${(bytes / 1024 ** 2).toFixed(0)} MiB`);

/**
 * How long ago, roughly: "3 min ago", "5 h ago", "2 days ago".
 * @param {string | null | undefined} iso
 */
export const ago = (iso) => {
  if (!iso) return '';
  const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  if (s < 90) return 'just now';
  if (s < 90 * 60) return `${Math.round(s / 60)} min ago`;
  if (s < 36 * 3600) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} days ago`;
};

const GOOD = new Set(['ok', 'active', 'open']);
const BAD = new Set(['disabled', 'no_push', 'unreachable', 'broken', 'expired', 'ended', 'revoked']);

/**
 * A state, coloured as Obsidian colours success and errors.
 * @param {string} s
 */
export const state = (s) =>
  el('span', { class: `state${GOOD.has(s) ? ' mod-good' : BAD.has(s) ? ' mod-bad' : ''}` }, s);
