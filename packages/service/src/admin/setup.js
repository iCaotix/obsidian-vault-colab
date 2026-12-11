// @ts-check

/** @import { SetupLinkInfo } from '@vault-colab/shared' */
import { $, when } from './dom.js';

// Setup links (design doc: Accounts, setup links): the one just made, with
// its QR code, and the welcome sheet to print for its person.

const SVG = 'http://www.w3.org/2000/svg';
/** Where BRAT installs the plugin from, for the welcome sheet (README: Plugin releases). */
const PLUGIN_REPO = 'iCaotix/obsidian-vault-colab';

/**
 * A setup link's QR code as SVG: its modules, a quiet zone of four, dark on white in any colour scheme.
 * @param {SetupLinkInfo['qr']} qr
 * @param {number} px
 */
function qrSvg(qr, px) {
  const side = qr.size + 8;
  const svg = document.createElementNS(SVG, 'svg');
  for (const [k, v] of Object.entries({
    viewBox: `-4 -4 ${side} ${side}`,
    width: px,
    height: px,
    'shape-rendering': 'crispEdges',
    role: 'img',
    'aria-label': 'QR code of the setup link',
  })) {
    svg.setAttribute(k, String(v));
  }
  const bg = document.createElementNS(SVG, 'rect');
  for (const [k, v] of Object.entries({ x: -4, y: -4, width: side, height: side, fill: '#fff' })) {
    bg.setAttribute(k, String(v));
  }
  const dark = document.createElementNS(SVG, 'path');
  dark.setAttribute('d', qr.path);
  dark.setAttribute('fill', '#000');
  svg.append(bg, dark);
  return svg;
}

/**
 * Show a new setup link once: its QR code, the link, and the welcome sheet to print.
 * @param {SetupLinkInfo} link
 */
export function showSetup(link) {
  $('setup-user').textContent = link.username;
  $('setup-vault').textContent = link.vault ? `, for the vault ${link.vault}` : '';
  $('setup-expires').textContent = when(link.expires_at);
  $('setup-link').textContent = link.link;
  $('setup-qr').replaceChildren(qrSvg(link.qr, 168));
  $('setup-result').hidden = false;

  $('sheet-name').textContent = link.author_name;
  $('sheet-service').textContent = link.service_url;
  $('sheet-user').textContent = link.username;
  $('sheet-vault').textContent = link.vault ? `, named ${link.vault}` : '';
  $('sheet-repo').textContent = PLUGIN_REPO;
  $('sheet-qr').replaceChildren(qrSvg(link.qr, 220));
  $('sheet-link').textContent = link.link;
  $('sheet-expires').textContent = when(link.expires_at);
  if (location.hash !== '#accounts') location.hash = '#accounts';
  $('setup-result').scrollIntoView({ block: 'start' });
}

export function hideSetup() {
  $('setup-result').hidden = true;
  for (const id of ['setup-link', 'sheet-link']) $(id).textContent = '';
  for (const id of ['setup-qr', 'sheet-qr']) $(id).replaceChildren();
}

/**
 * The code of a pasted setup link, or the text itself when it is the code alone.
 * @param {string} text
 */
export function setupCode(text) {
  const trimmed = text.trim();
  try {
    const url = new URL(trimmed);
    if (url.protocol === 'obsidian:') return url.searchParams.get('code') ?? '';
  } catch {
    // not a link: the code alone
  }
  return trimmed;
}

/** The setup result's own buttons: copy, print the sheet, close. */
export function wire() {
  $('copy-setup').addEventListener('click', () => navigator.clipboard.writeText($('setup-link').textContent ?? ''));
  $('print-setup').addEventListener('click', () => {
    // Only the sheet prints, and only while this asks for it: printing the page itself prints the page.
    document.body.classList.add('printing');
    window.print();
  });
  window.addEventListener('afterprint', () => document.body.classList.remove('printing'));
  $('close-setup').addEventListener('click', hideSetup);
}
