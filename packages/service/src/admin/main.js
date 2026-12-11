// @ts-check

// The admin page (design doc: Accounts, admin page), laid out like Obsidian's
// settings: a sidebar of pages, and groups of setting rows. This module logs
// in and out, and redraws every page from the service's answers; each page
// is a module of its own, which draws its part and wires its own controls.

/**
 * @import {
 *   AdminInviteInfo, AdminOverview, AdminSessionInfo, AdminSetupLinkInfo, AdminStatus, AdminUserInfo,
 *   AuditEntry, FederationAbout, MeResponse, PeerInfo,
 * } from '@vault-colab/shared'
 */
import * as accounts from './accounts.js';
import * as activity from './activity.js';
import { api, loggedIn, onSessionEnd, setToken } from './api.js';
import { $, el } from './dom.js';
import { icon } from './icons.js';
import * as invites from './invites.js';
import * as password from './password.js';
import * as peers from './peers.js';
import * as repos from './repos.js';
import * as sessions from './sessions.js';
import { hideSetup, setupCode, wire as wireSetup } from './setup.js';
import * as shares from './shares.js';
import * as status from './status.js';
import { applyFilter, notice, onAction, showError, showTab } from './ui.js';
import * as vaults from './vaults.js';
import { view } from './view.js';

/** Every page again, from the service's answers. */
async function refresh() {
  if (view.afterRefresh) notice(view.afterRefresh);
  view.afterRefresh = '';
  /**
   * @type {[MeResponse, AdminStatus, AdminInviteInfo[], AdminSetupLinkInfo[], AdminUserInfo[],
   *   AdminSessionInfo[], AdminOverview, PeerInfo[], FederationAbout, AuditEntry[]]}
   */
  const [mine, service, inviteList, setupLinks, users, sessionList, overview, peerList, about, audit] =
    await Promise.all([
      api('GET', '/me'),
      api('GET', '/admin/status'),
      api('GET', '/admin/invites'),
      api('GET', '/admin/setup-links'),
      api('GET', '/admin/users'),
      api('GET', '/admin/sessions'),
      api('GET', '/admin/overview'),
      api('GET', '/admin/peers'),
      api('GET', '/federation/v1/about'),
      api('GET', '/admin/audit'),
    ]);
  const now = new Date().toISOString();

  status.render(service.service);
  password.render(Boolean(users.find((u) => u.username === view.me)?.has_password));
  activity.render(audit);
  accounts.render(users, overview.vaults);
  invites.render(inviteList, setupLinks, now);
  sessions.render(sessionList);
  vaults.render(overview.vaults, mine.repos, users);
  repos.render(overview.repos, service.repos, mine.repos, users);
  shares.render(overview.shares);
  peers.render(peerList, about);
}

// --- logging in and out ---------------------------------------------------------

function showLogin(message = '') {
  setToken(null);
  $('app').hidden = true;
  $('login-screen').hidden = false;
  $('login-error').textContent = message;
}

async function showApp() {
  /** @type {MeResponse} */
  const info = await api('GET', '/me');
  if (!info.user.is_admin) {
    await api('POST', '/logout').catch(() => {});
    showLogin('This page is for the admin only.');
    return;
  }
  view.me = info.user.username;
  // For password managers: whose password the form changes.
  $('password-username', HTMLInputElement).value = view.me;
  $('who-name').textContent = `${view.me} · Vault Colab admin`;
  $('login-screen').hidden = true;
  $('app').hidden = false;
  showTab();
  await refresh();
}

const login = $('login', HTMLFormElement);
login.addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = new FormData(login);
  $('login-error').textContent = '';
  const setup = String(form.get('setup') ?? '').trim();
  if (!setup && (!form.get('username') || !form.get('password'))) {
    $('login-error').textContent = 'Enter a username and password, or a setup link.';
    return;
  }
  try {
    const res = setup
      ? await api('POST', '/setup', { code: setupCode(setup), device_name: 'Admin page' })
      : await api('POST', '/login', {
          username: form.get('username'),
          password: form.get('password'),
          device_name: 'Admin page',
        });
    setToken(res.token);
    login.reset();
    await showApp();
  } catch (err) {
    $('login-error').textContent = err instanceof Error ? err.message : String(err);
  }
});

$('logout').addEventListener('click', async () => {
  await api('POST', '/logout').catch(() => {});
  hideSetup();
  showLogin();
});

// --- start ------------------------------------------------------------------------

onSessionEnd(showLogin);
onAction(refresh);
window.addEventListener('hashchange', showTab);
$('filter').addEventListener('input', applyFilter);
$('refresh').addEventListener('click', () => refresh().catch(showError));
wireSetup();
for (const page of [accounts, invites, vaults, repos, peers, password]) page.wire(refresh);
activity.wire();

// Icons into the static page: the sidebar, the search, the dropdowns.
for (const node of /** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll('[data-icon]'))) {
  node.append(icon(node.dataset.icon ?? ''));
}
for (const node of document.querySelectorAll('.dropdown')) {
  const chevrons = el('span', { class: 'dropdown-icon' });
  chevrons.append(icon('chevrons-up-down'));
  node.append(chevrons);
}

if (loggedIn()) showApp().catch(() => showLogin());
else showLogin();
