// The admin page (design doc: Accounts, admin page), laid out like Obsidian's
// settings: a sidebar of pages, and groups of setting rows. Plain DOM, no
// libraries; every value goes in through textContent. The session token is
// kept in sessionStorage, so it ends with the tab.

const KEY = 'vault-colab-admin-token';
/** Where BRAT installs the plugin from, for the welcome sheet (README: Plugin releases). */
const PLUGIN_REPO = 'iCaotix/obsidian-vault-colab';
const SVG = 'http://www.w3.org/2000/svg';
const $ = (id) => document.getElementById(id);

/**
 * Lucide icons (ISC license, lucide.dev), as Obsidian bundles them: a list of
 * shapes, 6 a path, 1 a circle (filled when a fifth value is set), 0 a line,
 * 5 a rect.
 */
const ICONS = {
  gauge: [
    [6, 'm12 14 4-4'],
    [6, 'M3.34 19a10 10 0 1 1 17.32 0'],
  ],
  history: [
    [6, 'M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8'],
    [6, 'M3 3v5h5'],
    [6, 'M12 7v5l4 2'],
  ],
  users: [
    [6, 'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2'],
    [6, 'M16 3.128a4 4 0 0 1 0 7.744'],
    [6, 'M22 21v-2a4 4 0 0 0-3-3.87'],
    [1, 9, 7, 4],
  ],
  'user-plus': [
    [6, 'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2'],
    [1, 9, 7, 4],
    [0, 19, 8, 19, 14],
    [0, 22, 11, 16, 11],
  ],
  'monitor-smartphone': [
    [6, 'M18 8V6a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h8'],
    [6, 'M10 19v-3.96 3.15'],
    [6, 'M7 19h5'],
    [5, 16, 12, 6, 10, 2],
  ],
  vault: [
    [5, 3, 3, 18, 18, 2],
    [1, 7.5, 7.5, 0.5, 1],
    [6, 'm7.9 7.9 2.7 2.7'],
    [1, 16.5, 7.5, 0.5, 1],
    [6, 'm13.4 10.6 2.7-2.7'],
    [1, 7.5, 16.5, 0.5, 1],
    [6, 'm7.9 16.1 2.7-2.7'],
    [1, 16.5, 16.5, 0.5, 1],
    [6, 'm13.4 13.4 2.7 2.7'],
    [1, 12, 12, 2],
  ],
  'git-branch': [
    [6, 'M15 6a9 9 0 0 0-9 9V3'],
    [1, 18, 6, 3],
    [1, 6, 18, 3],
  ],
  'folder-symlink': [
    [
      6,
      'M2 9.35V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H20a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2h7',
    ],
    [6, 'm8 16 3-3-3-3'],
  ],
  network: [
    [5, 16, 16, 6, 6, 1],
    [5, 2, 16, 6, 6, 1],
    [5, 9, 2, 6, 6, 1],
    [6, 'M5 16v-3a1 1 0 0 1 1-1h12a1 1 0 0 1 1 1v3'],
    [6, 'M12 12V8'],
  ],
  'key-round': [
    [
      6,
      'M2.586 17.414A2 2 0 0 0 2 18.828V21a1 1 0 0 0 1 1h3a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h1a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h.172a2 2 0 0 0 1.414-.586l.814-.814a6.5 6.5 0 1 0-4-4z',
    ],
    [1, 16.5, 7.5, 0.5, 1],
  ],
  'log-out': [
    [6, 'm16 17 5-5-5-5'],
    [6, 'M21 12H9'],
    [6, 'M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4'],
  ],
  search: [
    [6, 'm21 21-4.34-4.34'],
    [1, 11, 11, 8],
  ],
  'chevrons-up-down': [
    [6, 'm7 15 5 5 5-5'],
    [6, 'm7 9 5-5 5 5'],
  ],
};

/** An icon as Obsidian draws it: 24 units, stroked in the current colour. */
function icon(name) {
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', `svg-icon lucide-${name}`);
  svg.setAttribute('aria-hidden', 'true');
  for (const [kind, ...v] of ICONS[name] ?? []) {
    const [tag, attrs] =
      kind === 6
        ? ['path', { d: v[0] }]
        : kind === 1
          ? ['circle', { cx: v[0], cy: v[1], r: v[2], ...(v[3] ? { fill: 'currentColor' } : {}) }]
          : kind === 0
            ? ['line', { x1: v[0], y1: v[1], x2: v[2], y2: v[3] }]
            : ['rect', { x: v[0], y: v[1], width: v[2], height: v[3], rx: v[4] ?? 0, ry: v[5] ?? v[4] ?? 0 }];
    const shape = document.createElementNS(SVG, tag);
    for (const [k, value] of Object.entries(attrs)) shape.setAttribute(k, String(value));
    svg.append(shape);
  }
  return svg;
}

const store = {
  get() {
    try {
      return sessionStorage.getItem(KEY);
    } catch {
      return null;
    }
  },
  set(token) {
    try {
      if (token) sessionStorage.setItem(KEY, token);
      else sessionStorage.removeItem(KEY);
    } catch {
      // the page still works for this load
    }
  },
};

let token = store.get();

async function api(method, path, body) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  if (res.status === 401 && path !== '/login' && path !== '/setup') {
    showLogin('The session ended. Log in again.');
    throw new Error('logged out');
  }
  if (!res.ok) {
    const err = new Error(data?.message ?? data?.error ?? `HTTP ${res.status}`);
    err.code = data?.error;
    throw err;
  }
  return data;
}

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') node.className = v;
    else if (k === 'onclick') node.addEventListener('click', v);
    else node.setAttribute(k, v);
  }
  for (const c of children) {
    if (c === null || c === undefined || c === false) continue;
    node.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return node;
}

const when = (iso) => (iso ? new Date(iso).toLocaleString() : '');
const size = (bytes) => {
  if (bytes == null) return '';
  return bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(2)} GiB` : `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
};
const mib = (bytes) => (bytes == null ? '' : `${(bytes / 1024 ** 2).toFixed(0)} MiB`);
/** How long ago, roughly: "3 min ago", "5 h ago", "2 days ago". */
const ago = (iso) => {
  if (!iso) return '';
  const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  if (s < 90) return 'just now';
  if (s < 90 * 60) return `${Math.round(s / 60)} min ago`;
  if (s < 36 * 3600) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} days ago`;
};
const AUTOSAVE = {
  night: 'saves by itself at night',
  idle: 'saves by itself when quiet',
  off: 'never saves by itself',
};

/** A state, coloured as Obsidian colours success and errors. */
const GOOD = new Set(['ok', 'active', 'open']);
const BAD = new Set(['disabled', 'no_push', 'unreachable', 'broken', 'expired', 'ended', 'revoked']);
const state = (s) => el('span', { class: `state${GOOD.has(s) ? ' mod-good' : BAD.has(s) ? ' mod-bad' : ''}` }, s);

/** The audit log's actions, as the Activity page says them. */
const ACTIONS = {
  login: 'logged in on',
  'login.failed': 'failed to log in as',
  'login.setup_link': 'logged in with a setup link on',
  'login.reset': 'reset the login of',
  'session.ended': 'ended a session of',
  'account.registered': 'registered with an invite',
  'account.created': 'created the account',
  'account.changed': 'changed the account',
  'account.password_changed': 'changed the password of',
  'account.disabled': 'disabled',
  'account.enabled': 'enabled',
  'account.deleted': 'deleted the account',
  'invite.created': 'created an invite',
  'invite.revoked': 'revoked an invite',
  'setup_link.created': 'made a setup link for',
  'setup_link.revoked': 'revoked a setup link of',
  'vault.created': 'created the vault',
  'vault.renamed': 'renamed a vault to',
  'vault.deleted': 'deleted the vault',
  'vault.repo_set': 'set the repo of the vault',
  'repo.connected': 'connected',
  'repo.verified': 'verified',
  'repo.changed': 'changed',
  'repo.disconnected': 'disconnected',
  'repo.owner_added': 'added an owner to',
  'repo.owner_removed': 'removed an owner from',
  'share.offered': 'shared',
  'share.changed': 'changed the share',
  'share.stopped': 'stopped sharing',
  'share.left': 'left the share',
  'share.added': 'added the shared folder',
  'peer.invite_created': 'invited a service',
  'peer.added': 'peered with',
  'peer.ended': 'ended the peering with',
};

// --- notices, as Obsidian's ---------------------------------------------------

/** A notice at the top right that goes by itself, or on a click. */
function notice(text, isError = false) {
  const node = el('div', { class: isError ? 'notice mod-error' : 'notice' }, text);
  node.addEventListener('click', () => node.remove());
  $('notices').append(node);
  setTimeout(() => node.remove(), isError ? 10_000 : 5_000);
}

const showError = (err) => {
  if (err.message !== 'logged out') notice(err.message, true);
};

// --- setting rows ---------------------------------------------------------------

/**
 * One setting row: a name, a description (a string, a node, or a list of
 * lines), and its controls on the right.
 */
function row(name, desc, ...controls) {
  const lines = (Array.isArray(desc) ? desc : [desc]).filter((d) => d !== null && d !== undefined && d !== '');
  return el(
    'div',
    { class: 'setting-item' },
    el(
      'div',
      { class: 'setting-item-info' },
      el('div', { class: 'setting-item-name' }, name),
      ...lines.map((line) =>
        line instanceof Node && line.classList?.contains('setting-item-description')
          ? line
          : el('div', { class: 'setting-item-description' }, line),
      ),
    ),
    el('div', { class: 'setting-item-control' }, ...controls),
  );
}

/** A description line in the colour of an error. */
const warningLine = (text) => el('div', { class: 'setting-item-description mod-warning' }, text);

/** Rows into one group of setting items, or a quiet line when there are none. */
function list(target, rows, empty) {
  const items = el('div', { class: 'setting-items' });
  if (rows.length === 0) {
    items.append(
      el('div', { class: 'setting-item mod-empty' }, el('div', { class: 'setting-item-description' }, empty)),
    );
  } else items.append(...rows);
  $(target).replaceChildren(items);
  applyFilter();
}

/** A group's heading row: its title, and controls on the right. */
const heading = (title, ...controls) =>
  el(
    'div',
    { class: 'setting-item setting-item-heading' },
    el('div', { class: 'setting-item-name' }, title),
    el('div', { class: 'setting-item-control' }, ...controls),
  );

/** A select in Obsidian's dropdown look: plain text, and its chevrons on a round button. */
function dropdown(select) {
  const icon_ = el('span', { class: 'dropdown-icon' });
  icon_.append(icon('chevrons-up-down'));
  return el('span', { class: 'dropdown' }, select, icon_);
}

/** A toggle, as Obsidian's: a checkbox in a sliding track. */
function toggleSwitch(label, checked, disabled = false) {
  const input = el('input', { type: 'checkbox' });
  input.checked = checked;
  input.disabled = disabled;
  return { node: el('label', { class: 'checkbox-container', 'aria-label': label }, input), input };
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

function button(label, action, cls = '', confirm = false) {
  let armedAt = 0;
  let disarm = null;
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
          await refresh();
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

/** A row's Manage button, which opens its panel below the list, or Close when it is open. */
const manage = (open, flip) => button(open ? 'Close' : 'Manage', flip);

// --- pages, as the settings window's tabs ---------------------------------------

const TABS = [...document.querySelectorAll('main > section')].map((s) => s.dataset.tab);

function showTab() {
  const wanted = location.hash.slice(1);
  const tab = TABS.includes(wanted) ? wanted : 'status';
  for (const section of document.querySelectorAll('main > section')) section.hidden = section.dataset.tab !== tab;
  for (const item of document.querySelectorAll('.vertical-tab-nav-item[data-tab]')) {
    item.classList.toggle('is-active', item.dataset.tab === tab);
  }
  $('filter').value = '';
  applyFilter();
  document.querySelector('.vertical-tab-content').scrollTop = 0;
}

/** The sidebar's search: hides the rows of this page that do not contain it. */
function applyFilter() {
  const words = $('filter').value.trim().toLowerCase().split(/\s+/).filter(Boolean);
  for (const item of document.querySelectorAll('main > section:not([hidden]) .setting-items > .setting-item')) {
    if (item.classList.contains('mod-empty') || item.closest('form')) continue;
    const text = item.textContent.toLowerCase();
    item.hidden = !words.every((w) => text.includes(w));
  }
}

// --- setup links and the welcome sheet ------------------------------------------

/** A setup link's QR code as SVG: its modules, a quiet zone of four, dark on white in any colour scheme. */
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

/** Show a new setup link once: its QR code, the link, and the welcome sheet to print. */
function showSetup(link) {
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

function hideSetup() {
  $('setup-result').hidden = true;
  for (const id of ['setup-link', 'sheet-link']) $(id).textContent = '';
  for (const id of ['setup-qr', 'sheet-qr']) $(id).replaceChildren();
}

/** The code of a pasted setup link, or the text itself when it is the code alone. */
function setupCode(text) {
  const trimmed = text.trim();
  try {
    const url = new URL(trimmed);
    if (url.protocol === 'obsidian:') return url.searchParams.get('code') ?? '';
  } catch {
    // not a link: the code alone
  }
  return trimmed;
}

// --- the pages' contents --------------------------------------------------------

/** A message for the next refresh to show. */
let afterRefresh = '';
/** The account, vault and repo whose panels are open, by id. */
let openUser = null;
let openVault = null;
let openRepo = null;
/** A repo whose verify found a history without the head the service last saw. */
let historyMismatch = null;
/** The admin's own username. */
let me = null;
/** Activity entries shown so far, newest first; Show older adds to them. */
let auditEntries = [];

async function refresh() {
  if (afterRefresh) notice(afterRefresh);
  afterRefresh = '';
  const [mine, status, invites, setupLinks, users, sessions, overview, peers, about, audit] = await Promise.all([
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

  statusRows(status.service);
  passwordForm(Boolean(users.find((u) => u.username === me)?.has_password));
  auditEntries = audit;
  auditList();

  list(
    'users',
    users.map((u) =>
      row(
        u.username,
        [
          `${u.author_name} <${u.author_email}>`,
          [
            u.is_admin ? 'admin' : null,
            u.remote
              ? 'logs in at their own service'
              : u.has_password
                ? 'logs in with a password'
                : 'logs in with setup links',
            `since ${when(u.created_at)}`,
          ]
            .filter(Boolean)
            .join(' · '),
        ],
        state(u.state),
        u.remote ? null : manage(openUser === u.id, () => (openUser = openUser === u.id ? null : u.id)),
        u.state === 'active'
          ? u.is_admin
            ? null
            : button('Disable', () => api('POST', `/admin/users/${u.id}/disable`), 'danger', true)
          : button('Enable', () => api('POST', `/admin/users/${u.id}/enable`)),
      ),
    ),
    'No accounts.',
  );
  userPanel(
    users.find((u) => u.id === openUser),
    overview.vaults,
  );

  list(
    'invites',
    invites.map((i) => {
      const open = !i.used_at && i.expires_at >= now;
      return row(
        i.label || `Invite ${i.id}`,
        [
          `created ${when(i.created_at)} by ${i.created_by} · expires ${when(i.expires_at)}`,
          i.used_at ? `used by ${i.used_by ?? 'a deleted account'}, ${when(i.used_at)}` : null,
        ],
        i.used_at ? state('used') : state(open ? 'open' : 'expired'),
        open ? button('Revoke', () => api('DELETE', `/invites/${i.id}`), 'danger', true) : null,
      );
    }),
    'No invites yet.',
  );

  list(
    'setup-links',
    setupLinks.map((l) => {
      const open = !l.used_at && l.expires_at >= now;
      return row(
        l.vault ? `${l.username}, for the vault ${l.vault}` : l.username,
        [
          `made ${when(l.created_at)}${l.created_by ? ` by ${l.created_by}` : ''} · expires ${when(l.expires_at)}`,
          l.used_at ? `used on ${l.used_device}, ${when(l.used_at)}` : null,
        ],
        l.used_at ? state('used') : state(open ? 'open' : 'expired'),
        open ? button('Revoke', () => api('DELETE', `/admin/setup-links/${l.id}`), 'danger', true) : null,
      );
    }),
    'No setup links yet.',
  );

  list(
    'sessions',
    sessions.map((s) =>
      row(
        s.current ? `${s.device_name} (this page)` : s.device_name,
        [
          [s.username, s.client_version ? `plugin ${s.client_version}` : null].filter(Boolean).join(' · '),
          `last used ${ago(s.last_used_at)} · logged in ${when(s.created_at)}`,
        ],
        s.current ? null : button('End', () => api('DELETE', `/admin/sessions/${s.id}`), 'danger', true),
      ),
    ),
    'No sessions.',
  );

  list(
    'vaults',
    overview.vaults.map((v) =>
      row(
        v.name,
        [
          `of ${v.username}`,
          `${v.repo ?? 'no repo'} · ${v.shared_folders} shared folder${v.shared_folders === 1 ? '' : 's'}`,
        ],
        v.remote ? null : manage(openVault === v.id, () => (openVault = openVault === v.id ? null : v.id)),
      ),
    ),
    'No vaults.',
  );
  vaultPanel(
    overview.vaults.find((v) => v.id === openVault),
    mine.repos,
  );
  userOptions($('create-vault').elements.user, users);

  list(
    'repos',
    overview.repos.map((r) => {
      const health = status.repos.find((h) => h.id === r.id) ?? {};
      const saves =
        r.autosave === 'idle' ? `saves by itself after ${r.autosave_idle_minutes} min quiet` : AUTOSAVE[r.autosave];
      return row(
        r.url,
        [
          [
            r.branch,
            r.auth_kind,
            r.size_bytes != null ? `${size(r.size_bytes)} (alert every ${size(r.size_alert_step)})` : null,
          ]
            .filter(Boolean)
            .join(' · '),
          [
            health.unsaved == null ? null : `${health.unsaved} unsaved`,
            health.last_fetch_at ? `fetched ${ago(health.last_fetch_at)}` : 'not fetched since the start',
            saves,
          ]
            .filter(Boolean)
            .join(' · '),
          `owners: ${r.owners.join(', ')}`,
          r.state_detail ? warningLine(r.state_detail) : null,
          health.autosave_failed_at ? warningLine(`saving by itself failed ${ago(health.autosave_failed_at)}`) : null,
        ],
        state(r.state),
        mine.repos.some((m) => m.id === r.id)
          ? manage(openRepo === r.id, () => (openRepo = openRepo === r.id ? null : r.id))
          : null,
      );
    }),
    'No repos.',
  );
  repoPanel(
    mine.repos.find((r) => r.id === openRepo),
    users,
  );

  list(
    'shares',
    overview.shares.map((s) =>
      row(
        s.path,
        [
          s.repo,
          `${s.shared_by} → ${s.recipient} · ${s.mode === 'rw' ? 'can edit' : 'read only'} · since ${when(s.created_at)}`,
        ],
        state(s.state),
      ),
    ),
    'Nothing is shared.',
  );

  $('own-name').textContent = about.name;
  list(
    'peers',
    peers.map((p) =>
      row(
        p.name,
        [p.url, `since ${when(p.created_at)}`, p.plain_http ? warningLine('plain http: unencrypted') : null],
        state(p.state),
        p.state === 'active'
          ? button(
              'End',
              async () => {
                const { peer_told } = await api('DELETE', `/admin/peers/${p.id}`);
                if (!peer_told) afterRefresh = `${p.name} could not be told; the peering ended here only.`;
              },
              'danger',
              true,
            )
          : null,
      ),
    ),
    'No peers.',
  );
}

/** The Status page: the service, its memory, connections and database snapshot. */
function statusRows(s) {
  const m = s.memory;
  const box = m.container;
  const tight = box.limit && box.current / box.limit > 0.85;
  const containerLine =
    box.limit != null
      ? `container ${mib(box.current)} of ${mib(box.limit)} (${Math.round((box.current / box.limit) * 100)} %)`
      : box.current != null
        ? `container ${mib(box.current)}, no limit`
        : 'no container limit seen';
  const snap = s.snapshot;
  const late = snap?.at && Date.now() - Date.parse(snap.at) > 2 * snap.every_ms;
  const c = s.connections;
  list(
    'status',
    [
      row(s.name, [s.url, `schema ${s.schema_version} · Node ${s.node}`]),
      row('Running', `since ${when(s.started_at)}`, state(ago(s.started_at).replace(' ago', ''))),
      row(
        'Memory',
        [
          `process ${mib(m.rss)} · heap ${mib(m.heap_used)} of ${mib(m.heap_total)}`,
          tight ? warningLine(containerLine) : containerLine,
        ],
        box.limit ? state(`${Math.round((box.current / box.limit) * 100)} %`) : null,
      ),
      row(
        'Connections',
        c
          ? `${c.live.documents} live notes open · ${c.live.sockets} live sockets · ${c.events.sockets} event sockets`
          : 'not counted here',
      ),
      row(
        'Database snapshot',
        snap
          ? snap.at
            ? [
                late ? warningLine(`${ago(snap.at)}, ${when(snap.at)}`) : `${ago(snap.at)}, ${when(snap.at)}`,
                size(snap.bytes),
              ]
            : warningLine('none yet')
          : 'off',
      ),
      row('Saves at night', s.autosave_hour == null ? 'off' : `at ${s.autosave_hour}:00, service time`),
    ],
    '',
  );
}

function auditList() {
  list(
    'audit',
    auditEntries.map((e) =>
      row([e.actor ?? 'Someone', ACTIONS[e.action] ?? e.action, e.target].filter(Boolean).join(' '), [
        e.detail,
        when(e.at),
      ]),
    ),
    'Nothing yet.',
  );
  // A full page means there may be more.
  $('older-audit').hidden = auditEntries.length === 0 || auditEntries.length % 100 !== 0;
}

/** A panel below a list: a heading with Close, and its rows. */
function panel(target, title, close, rows) {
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

/** The open account's panel: its author, setup links for it, resetting its login, deleting it. */
function userPanel(user, vaults) {
  if (!user) {
    $('user-panel').hidden = true;
    openUser = null;
    return;
  }
  const name = el('input', { value: user.author_name, 'aria-label': 'Name', autocomplete: 'off' });
  const email = el('input', { value: user.author_email, type: 'email', 'aria-label': 'Email', autocomplete: 'off' });
  const admin = toggleSwitch('Admin', Boolean(user.is_admin), user.username === me);
  const rows = [
    row('Name', 'The author of the commits this account makes from now on.', name),
    row('Email for commits', null, email),
    row('Admin', user.username === me ? 'You cannot take your own role away.' : 'Can use this page.', admin.node),
    row(
      '',
      null,
      button('Save', () =>
        api('PATCH', `/admin/users/${user.id}`, {
          author_name: name.value.trim(),
          author_email: email.value.trim(),
          is_admin: admin.input.checked,
        }),
      ),
    ),
  ];

  if (user.state !== 'active') {
    rows.push(
      row(
        'Delete account',
        'Its vaults, its ownerships and the folders shared with it go, and Activity keeps its name. Refused while it alone owns a repo, has shared folders still open, or has folders from users of peers. Enable it instead to make setup links for it.',
        button(
          'Delete account',
          async () => {
            await api('DELETE', `/admin/users/${user.id}`);
            openUser = null;
          },
          'danger',
          true,
        ),
      ),
    );
  } else {
    const select = el('select', { 'aria-label': 'Vault' }, el('option', { value: '' }, 'The device picks a vault'));
    for (const v of vaults.filter((v) => v.username === user.username)) {
      select.append(el('option', { value: String(v.id) }, v.name));
    }
    rows.push(
      row(
        'New setup link',
        'Logs in one more device of this account, once, and takes it to the vault chosen here.',
        dropdown(select),
        button('New setup link', async () => {
          const vault = select.value ? Number(select.value) : null;
          showSetup(await api('POST', `/admin/users/${user.id}/setup-links`, { vault_id: vault }));
        }),
      ),
    );
    if (user.username !== me) {
      rows.push(
        row(
          'Reset login',
          'For a lost device or a password someone else knows: every session of the account ends, here and at peers, its password and open setup links stop working, and a new setup link shows.',
          button(
            'Reset login',
            async () => showSetup(await api('POST', `/admin/users/${user.id}/setup-links`, { reset: true })),
            'danger',
            true,
          ),
        ),
      );
    }
  }
  panel('user-panel', `${user.username}: ${user.author_name}`, () => (openUser = null), rows);
}

/** The admin's own password form: without a current password for an account made with a setup link. */
function passwordForm(hasPassword) {
  $('current-password-item').hidden = !hasPassword;
  $('password-form').elements.current.required = hasPassword;
}

/** The local, active accounts as options, keeping the one chosen. */
function userOptions(select, users) {
  const chosen = select.value;
  select.replaceChildren(
    ...users
      .filter((u) => !u.remote && u.state === 'active')
      .map((u) => el('option', { value: String(u.id) }, u.username)),
  );
  if (chosen) select.value = chosen;
}

/** The open vault's panel: its name, its repo, and deleting it while it is empty. */
function vaultPanel(vault, ownRepos) {
  if (!vault) {
    $('vault-panel').hidden = true;
    openVault = null;
    return;
  }
  const name = el('input', { value: vault.name, 'aria-label': 'Vault name', autocomplete: 'off' });
  const select = el('select', { 'aria-label': 'Repo' }, el('option', { value: '' }, 'No repo'));
  for (const r of ownRepos) {
    const option = el('option', { value: String(r.id) }, `${r.url} (${r.branch})`);
    if (r.id === vault.repo_id) option.setAttribute('selected', '');
    select.append(option);
  }
  if (vault.repo_id && !ownRepos.some((r) => r.id === vault.repo_id)) {
    select.append(
      el('option', { value: String(vault.repo_id), disabled: '', selected: '' }, `${vault.repo} (not yours)`),
    );
  }
  const rows = [
    row(
      'Name',
      null,
      name,
      button('Rename', () => api('PATCH', `/admin/vaults/${vault.id}`, { name: name.value.trim() })),
    ),
    row(
      'Repo',
      [
        "The vault's repo, from those you own; without one, only folders shared with them sync.",
        `Setting one makes ${vault.username} an owner of it, with every right you have on it: reading and changing every file, sharing its folders, changing its location and credential, and removing other owners, you included. The repo also holds the vault's plugins, so its owners can change the code Obsidian runs on each other's devices.`,
      ],
      dropdown(select),
      button(
        'Set repo',
        () => api('PUT', `/admin/vaults/${vault.id}/root`, { repo_id: select.value ? Number(select.value) : null }),
        'mod-cta',
        true,
      ),
    ),
    vault.mounts === 0
      ? row(
          'Delete vault',
          'Only while it has no repo and no shared folders.',
          button(
            'Delete vault',
            async () => {
              await api('DELETE', `/admin/vaults/${vault.id}`);
              openVault = null;
            },
            'danger',
            true,
          ),
        )
      : row('Delete vault', 'A vault with a repo or shared folders is deleted by its user.'),
  ];
  panel('vault-panel', `${vault.username}: ${vault.name}`, () => (openVault = null), rows);
}

/** The open repo's panel, for a repo the admin owns: key, verify, move, owners, disconnect. */
function repoPanel(repo, users) {
  if (!repo) {
    $('repo-panel').hidden = true;
    openRepo = null;
    return;
  }
  const rows = [];
  const verify = [
    button('Verify', async () => {
      try {
        await api('POST', `/repos/${repo.id}/verify`);
        historyMismatch = null;
      } catch (err) {
        if (err.code !== 'history_mismatch') throw err;
        // Shown with the button that takes it anyway.
        historyMismatch = repo.id;
        afterRefresh = err.message;
      }
    }),
  ];
  if (historyMismatch === repo.id) {
    verify.push(
      button(
        'Take the different history',
        async () => {
          await api('POST', `/repos/${repo.id}/verify`, { accept_history: true });
          historyMismatch = null;
        },
        'danger',
        true,
      ),
    );
  }
  rows.push(
    row(
      el('span', {}, 'State: ', state(repo.state)),
      repo.state_detail ? warningLine(repo.state_detail) : 'Verify clones the repo and checks that it can push.',
      ...verify,
    ),
  );

  if (repo.auth_kind === 'ssh' && repo.public_key) {
    rows.push(
      row(
        'Deploy key',
        ['Add it on the Git host as a deploy key with write access, then verify.', el('code', {}, repo.public_key)],
        button('Copy key', () => navigator.clipboard.writeText(repo.public_key)),
        button('Rotate key', () => api('PATCH', `/repos/${repo.id}`, { rotate_key: true }), 'danger', true),
      ),
    );
  }

  const url = el('input', { value: repo.url, 'aria-label': 'Clone URL', autocomplete: 'off', class: 'mod-wide' });
  const branch = el('input', { value: repo.branch, 'aria-label': 'Branch', autocomplete: 'off' });
  const https = repo.auth_kind === 'https';
  const username = el('input', { placeholder: 'username', 'aria-label': 'Username', autocomplete: 'off' });
  const secret = el('input', {
    type: 'password',
    placeholder: 'new token',
    'aria-label': 'Token',
    autocomplete: 'off',
  });
  rows.push(
    row(
      'Clone URL',
      {
        https: 'A repo on another host needs its username and token again.',
        ssh: 'A moved repo keeps its deploy key, to add on the new host.',
        none: null,
      }[repo.auth_kind],
      url,
    ),
    row('Branch', null, branch),
  );
  if (https)
    rows.push(row('Username and token', 'Replace the token, or give it again for a new host.', username, secret));
  rows.push(
    row(
      '',
      'It is unverified until verified again.',
      button('Save', async () => {
        const change = {};
        if (url.value.trim() !== repo.url) change.url = url.value.trim();
        if (branch.value.trim() !== repo.branch) change.branch = branch.value.trim();
        if (https && secret.value) Object.assign(change, { username: username.value.trim(), token: secret.value });
        if (Object.keys(change).length > 0) await api('PATCH', `/repos/${repo.id}`, change);
      }),
    ),
  );

  for (const o of repo.owners) {
    rows.push(
      row(
        o === me ? `${o} (you)` : o,
        o === me ? 'Leaving hands the repo to its other owners.' : 'Owner',
        button(
          o === me ? 'Leave' : 'Remove',
          async () => {
            await api('DELETE', `/repos/${repo.id}/owners/${encodeURIComponent(o)}`);
            if (o === me) openRepo = null;
          },
          'danger',
          true,
        ),
      ),
    );
  }
  const candidates = users.filter((u) => !u.remote && u.state === 'active' && !repo.owners.includes(u.username));
  if (candidates.length > 0) {
    const pick = el(
      'select',
      { 'aria-label': 'New owner' },
      ...candidates.map((u) => el('option', { value: u.username }, u.username)),
    );
    rows.push(
      row(
        'Add an owner',
        'Owners each have every right on the repo, its plugins included.',
        dropdown(pick),
        button('Add owner', () => api('POST', `/repos/${repo.id}/owners`, { username: pick.value }), '', true),
      ),
    );
  }
  rows.push(
    row(
      'Disconnect',
      'Needs every shared folder of the repo stopped and its unsaved files saved; the repo on its host stays.',
      button(
        'Disconnect',
        async () => {
          await api('DELETE', `/repos/${repo.id}`);
          openRepo = null;
        },
        'danger',
        true,
      ),
    ),
  );
  panel('repo-panel', repo.url, () => (openRepo = null), rows);
}

// --- logging in and out ---------------------------------------------------------

function showLogin(message = '') {
  token = null;
  store.set(null);
  $('app').hidden = true;
  $('login-screen').hidden = false;
  $('login-error').textContent = message;
}

async function showApp() {
  const info = await api('GET', '/me');
  if (!info.user.is_admin) {
    await api('POST', '/logout').catch(() => {});
    showLogin('This page is for the admin only.');
    return;
  }
  me = info.user.username;
  // For password managers: whose password the form changes.
  $('password-username').value = me;
  $('who-name').textContent = `${me} · Vault Colab admin`;
  $('login-screen').hidden = true;
  $('app').hidden = false;
  showTab();
  await refresh();
}

$('login').addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = new FormData(e.target);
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
    token = res.token;
    store.set(token);
    e.target.reset();
    await showApp();
  } catch (err) {
    $('login-error').textContent = err.message;
  }
});

$('logout').addEventListener('click', async () => {
  await api('POST', '/logout').catch(() => {});
  hideSetup();
  showLogin();
});

// --- the pages' own controls ----------------------------------------------------

window.addEventListener('hashchange', showTab);
$('filter').addEventListener('input', applyFilter);
$('refresh').addEventListener('click', () => refresh().catch(showError));

$('password-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = new FormData(e.target);
  if (form.get('new') !== form.get('repeat')) {
    notice('The two new passwords differ.', true);
    return;
  }
  try {
    await api('PATCH', '/me', { password: { current: form.get('current') ?? '', new: form.get('new') } });
    e.target.reset();
    afterRefresh = 'Password changed. Every other session of your account ended.';
    await refresh();
  } catch (err) {
    showError(err);
  }
});

$('older-audit').addEventListener('click', async () => {
  const last = auditEntries.at(-1);
  try {
    auditEntries = auditEntries.concat(await api('GET', `/admin/audit?before=${last.id}`));
    auditList();
  } catch (err) {
    showError(err);
  }
});

/**
 * A form that its list's button opens: while it is open, that button is
 * hidden, since the form's own button does the same.
 */
function openForm(form, opener) {
  $(form).hidden = false;
  $(opener).hidden = true;
  $(form).querySelector('input:not([type="hidden"])')?.focus();
}

function closeForm(form, opener) {
  $(form).reset();
  // A reset fires no change: the rows a choice shows go back with it.
  $(form).elements.auth_kind?.dispatchEvent(new Event('change'));
  $(form).hidden = true;
  $(opener).hidden = false;
}

$('new-account').addEventListener('click', () => openForm('create-account', 'new-account'));
$('cancel-account').addEventListener('click', () => closeForm('create-account', 'new-account'));

$('create-account').addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = new FormData(e.target);
  const body = { username: String(form.get('username')).trim(), author_name: String(form.get('author_name')).trim() };
  const email = String(form.get('author_email') ?? '').trim();
  const vault = String(form.get('vault') ?? '').trim();
  if (email) body.author_email = email;
  if (vault) body.vault = vault;
  if (form.get('is_admin')) body.is_admin = true;
  try {
    showSetup(await api('POST', '/admin/users', body));
    closeForm('create-account', 'new-account');
    await refresh();
  } catch (err) {
    showError(err);
  }
});

$('copy-setup').addEventListener('click', () => navigator.clipboard.writeText($('setup-link').textContent));
$('print-setup').addEventListener('click', () => {
  // Only the sheet prints, and only while this asks for it: printing the page itself prints the page.
  document.body.classList.add('printing');
  window.print();
});
window.addEventListener('afterprint', () => document.body.classList.remove('printing'));
$('close-setup').addEventListener('click', hideSetup);

$('new-invite').addEventListener('click', async () => {
  try {
    const label = $('invite-label').value.trim();
    const invite = await api('POST', '/invites', label ? { label } : {});
    $('invite-label').value = '';
    $('invite-token').textContent = invite.token;
    $('invite-expires').textContent = when(invite.expires_at);
    $('new-invite-result').hidden = false;
    await refresh();
  } catch (err) {
    showError(err);
  }
});
$('copy-invite').addEventListener('click', () => navigator.clipboard.writeText($('invite-token').textContent));
$('close-invite').addEventListener('click', () => {
  $('new-invite-result').hidden = true;
  $('invite-token').textContent = '';
});

$('new-vault').addEventListener('click', () => openForm('create-vault', 'new-vault'));
$('cancel-vault').addEventListener('click', () => closeForm('create-vault', 'new-vault'));

$('create-vault').addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = new FormData(e.target);
  try {
    const vault = await api('POST', `/admin/users/${form.get('user')}/vaults`, {
      name: String(form.get('name')).trim(),
    });
    closeForm('create-vault', 'new-vault');
    openVault = vault.id;
    await refresh();
  } catch (err) {
    showError(err);
  }
});

$('new-repo').addEventListener('click', () => openForm('connect-repo', 'new-repo'));
$('cancel-repo').addEventListener('click', () => closeForm('connect-repo', 'new-repo'));

$('connect-repo').elements.auth_kind.addEventListener('change', (e) => {
  for (const item of document.querySelectorAll('#connect-repo .https-only')) item.hidden = e.target.value !== 'https';
});

$('connect-repo').addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = new FormData(e.target);
  const body = {
    url: String(form.get('url')).trim(),
    branch: String(form.get('branch')).trim(),
    auth_kind: form.get('auth_kind'),
  };
  if (body.auth_kind === 'https') Object.assign(body, { username: form.get('username'), token: form.get('token') });
  try {
    const repo = await api('POST', '/repos', body);
    closeForm('connect-repo', 'new-repo');
    openRepo = repo.id;
    // An SSH repo needs its deploy key on the host first; the panel shows it.
    if (repo.auth_kind !== 'ssh') {
      await api('POST', `/repos/${repo.id}/verify`).catch((err) => {
        afterRefresh = err.message;
      });
    }
    await refresh();
  } catch (err) {
    showError(err);
  }
});

$('new-peer-invite').addEventListener('click', async () => {
  try {
    const invite = await api('POST', '/admin/peers/invites');
    $('peer-invite-url').textContent = invite.url;
    $('peer-invite-code').textContent = invite.code;
    $('peer-invite-expires').textContent = when(invite.expires_at);
    $('peer-invite-plain').hidden = !invite.url.startsWith('http:');
    $('new-peer-invite-result').hidden = false;
  } catch (err) {
    showError(err);
  }
});
$('copy-peer-invite').addEventListener('click', () => navigator.clipboard.writeText($('peer-invite-code').textContent));
$('close-peer-invite').addEventListener('click', () => {
  $('new-peer-invite-result').hidden = true;
  $('peer-invite-code').textContent = '';
});

$('redeem-peer').addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = new FormData(e.target);
  try {
    await api('POST', '/admin/peers', { url: form.get('url'), code: form.get('code') });
    e.target.reset();
    await refresh();
  } catch (err) {
    showError(err);
  }
});

// --- start ------------------------------------------------------------------------

// Icons into the static page: the sidebar, the search, the dropdowns.
for (const node of document.querySelectorAll('[data-icon]')) node.append(icon(node.dataset.icon));
for (const node of document.querySelectorAll('.dropdown')) {
  const chevrons = el('span', { class: 'dropdown-icon' });
  chevrons.append(icon('chevrons-up-down'));
  node.append(chevrons);
}

if (token) showApp().catch(() => showLogin());
else showLogin();
