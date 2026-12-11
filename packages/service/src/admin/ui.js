// @ts-check

import { $, el } from './dom.js';
import { icon } from './icons.js';

// The parts every page is made of, as Obsidian's settings: notices, setting
// rows and their groups, dropdowns, toggles, buttons, panels, the pages'
// tabs and the sidebar's search, and the forms a list's button opens.

/** @typedef {import('./dom.js').Child} Child */

// --- notices, as Obsidian's ---------------------------------------------------

/**
 * A notice at the top right that goes by itself, or on a click.
 * @param {string} text
 */
export function notice(text, isError = false) {
  const node = el('div', { class: isError ? 'notice mod-error' : 'notice' }, text);
  node.addEventListener('click', () => node.remove());
  $('notices').append(node);
  setTimeout(() => node.remove(), isError ? 10_000 : 5_000);
}

/**
 * An error as a notice; a session that ended shows the login instead.
 * @param {unknown} err
 */
export const showError = (err) => {
  const message = err instanceof Error ? err.message : String(err);
  if (message !== 'logged out') notice(message, true);
};

// --- setting rows ---------------------------------------------------------------

/**
 * One setting row: a name, a description (a string, a node, or a list of
 * lines), and its controls on the right.
 * @param {Child} name
 * @param {Child | Child[]} desc
 * @param {Child[]} controls
 */
export function row(name, desc, ...controls) {
  const lines = (Array.isArray(desc) ? desc : [desc]).filter((d) => d !== null && d !== undefined && d !== '');
  return el(
    'div',
    { class: 'setting-item' },
    el(
      'div',
      { class: 'setting-item-info' },
      el('div', { class: 'setting-item-name' }, name),
      ...lines.map((line) =>
        line instanceof Element && line.classList.contains('setting-item-description')
          ? line
          : el('div', { class: 'setting-item-description' }, line),
      ),
    ),
    el('div', { class: 'setting-item-control' }, ...controls),
  );
}

/**
 * A description line in the colour of an error.
 * @param {string} text
 */
export const warningLine = (text) => el('div', { class: 'setting-item-description mod-warning' }, text);

/**
 * Rows into one group of setting items, or a quiet line when there are none.
 * @param {string} target
 * @param {HTMLElement[]} rows
 * @param {string} empty
 */
export function list(target, rows, empty) {
  const items = el('div', { class: 'setting-items' });
  if (rows.length === 0) {
    items.append(
      el('div', { class: 'setting-item mod-empty' }, el('div', { class: 'setting-item-description' }, empty)),
    );
  } else items.append(...rows);
  $(target).replaceChildren(items);
  applyFilter();
}

/**
 * A group's heading row: its title, and controls on the right.
 * @param {string} title
 * @param {Child[]} controls
 */
export const heading = (title, ...controls) =>
  el(
    'div',
    { class: 'setting-item setting-item-heading' },
    el('div', { class: 'setting-item-name' }, title),
    el('div', { class: 'setting-item-control' }, ...controls),
  );

/**
 * A select in Obsidian's dropdown look: plain text, and its chevrons on a round button.
 * @param {HTMLSelectElement} select
 */
export function dropdown(select) {
  const chevrons = el('span', { class: 'dropdown-icon' });
  chevrons.append(icon('chevrons-up-down'));
  return el('span', { class: 'dropdown' }, select, chevrons);
}

/**
 * A toggle, as Obsidian's: a checkbox in a sliding track.
 * @param {string} label
 * @param {boolean} checked
 */
export function toggleSwitch(label, checked, disabled = false) {
  const input = el('input', { type: 'checkbox' });
  input.checked = checked;
  input.disabled = disabled;
  return { node: el('label', { class: 'checkbox-container', 'aria-label': label }, input), input };
}

/** @type {() => Promise<void>} */
let redraw = async () => {};

/**
 * What a button runs after its action: main.js redraws every page.
 * @param {() => Promise<void>} fn
 */
export function onAction(fn) {
  redraw = fn;
}

/**
 * A button that runs `action` and redraws the page. With `confirm`, the first
 * click only asks ("End?") and a second one acts: ending, disabling and
 * revoking take one deliberate click more. The second click has to come at
 * least half a second later, so a double click never acts, and rows that move
 * up after an action never take a stray click for one of their own.
 */
const CONFIRM_MIN_MS = 500;
const CONFIRM_MAX_MS = 4000;

/**
 * @param {string} label
 * @param {() => unknown} action
 */
export function button(label, action, cls = '', confirm = false) {
  let armedAt = 0;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let disarm;
  const reset = () => {
    armedAt = 0;
    clearTimeout(disarm);
    node.textContent = label;
    node.classList.remove('armed');
  };
  const node = el(
    'button',
    {
      type: 'button',
      class: cls,
      onclick: async () => {
        if (confirm && armedAt === 0) {
          armedAt = Date.now();
          node.textContent = `${label}?`;
          node.classList.add('armed');
          disarm = setTimeout(reset, CONFIRM_MAX_MS);
          return;
        }
        if (confirm && Date.now() - armedAt < CONFIRM_MIN_MS) return;
        reset();
        node.disabled = true;
        try {
          await action();
          await redraw();
        } catch (err) {
          showError(err);
        } finally {
          node.disabled = false;
        }
      },
    },
    label,
  );
  return node;
}

/**
 * A row's Manage button, which opens its panel below the list, or Close when it is open.
 * @param {boolean} open
 * @param {() => unknown} flip
 */
export const manage = (open, flip) => button(open ? 'Close' : 'Manage', flip);

/**
 * A panel below a list: a heading with Close, and its rows.
 * @param {string} target
 * @param {string} title
 * @param {() => unknown} close
 * @param {HTMLElement[]} rows
 */
export function panel(target, title, close, rows) {
  const box = $(target);
  box.replaceChildren(
    heading(
      title,
      button('Close', async () => close()),
    ),
    el('div', { class: 'setting-items' }, ...rows),
  );
  box.hidden = false;
}

// --- pages, as the settings window's tabs ---------------------------------------

/** @param {string} selector */
const sections = (selector = 'main > section') =>
  /** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll(selector));

const TABS = [...sections()].map((s) => s.dataset.tab);

/** The page the address names, or Status. */
export function showTab() {
  const wanted = location.hash.slice(1);
  const tab = TABS.includes(wanted) ? wanted : 'status';
  for (const section of sections()) section.hidden = section.dataset.tab !== tab;
  for (const item of sections('.vertical-tab-nav-item[data-tab]')) {
    item.classList.toggle('is-active', item.dataset.tab === tab);
  }
  $('filter', HTMLInputElement).value = '';
  applyFilter();
  const content = document.querySelector('.vertical-tab-content');
  if (content) content.scrollTop = 0;
}

/** The sidebar's search: hides the rows of this page that do not contain it. */
export function applyFilter() {
  const words = $('filter', HTMLInputElement).value.trim().toLowerCase().split(/\s+/).filter(Boolean);
  for (const item of sections('main > section:not([hidden]) .setting-items > .setting-item')) {
    if (item.classList.contains('mod-empty') || item.closest('form')) continue;
    const text = (item.textContent ?? '').toLowerCase();
    item.hidden = !words.every((w) => text.includes(w));
  }
}

// --- forms that a list's button opens ---------------------------------------------

/**
 * A form that its list's button opens: while it is open, that button is
 * hidden, since the form's own button does the same.
 * @param {string} form
 * @param {string} opener
 */
export function openForm(form, opener) {
  $(form).hidden = false;
  $(opener).hidden = true;
  $(form)
    .querySelector(/** @type {'input'} */ ('input:not([type="hidden"])'))
    ?.focus();
}

/**
 * @param {string} form
 * @param {string} opener
 */
export function closeForm(form, opener) {
  const node = $(form, HTMLFormElement);
  node.reset();
  // A reset fires no change: the rows a choice shows go back with it.
  /** @type {HTMLElement | null} */ (node.elements.namedItem('auth_kind'))?.dispatchEvent(new Event('change'));
  node.hidden = true;
  $(opener).hidden = false;
}
