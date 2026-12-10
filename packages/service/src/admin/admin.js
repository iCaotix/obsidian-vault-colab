// The admin page (design doc: Accounts, admin page). Plain DOM, no
// libraries; every value goes in through textContent. The session token is
// kept in sessionStorage, so it ends with the tab.

const KEY = 'vault-colab-admin-token';
/** Where BRAT installs the plugin from, for the welcome sheet (README: Plugin releases). */
const PLUGIN_REPO = 'iCaotix/obsidian-vault-colab';
const SVG = 'http://www.w3.org/2000/svg';
const $ = (id) => document.getElementById(id);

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
  if (!res.ok) throw new Error(data?.message ?? data?.error ?? `HTTP ${res.status}`);
  return data;
}

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') node.className = v;
    else if (k === 'onclick') node.addEventListener('click', v);
    else node.setAttribute(k, v);
  }
  for (const c of children) node.append(c instanceof Node ? c : document.createTextNode(c ?? ''));
  return node;
}

const when = (iso) => (iso ? new Date(iso).toLocaleString() : '');
const size = (bytes) => {
  if (bytes == null) return '';
  return bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(2)} GiB` : `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
};
const state = (s) => el('span', { class: `state-${s}` }, s);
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
const AUTOSAVE = { night: 'at night', idle: 'when quiet', off: 'never' };

/** The audit log's actions, as the Activity table says them. */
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

/** Activity entries shown so far, newest first; Show older adds to them. */
let auditEntries = [];

function auditTable() {
  table(
    'audit',
    ['When', 'Who', 'Did', 'What', 'Detail'],
    auditEntries.map((e) => [
      when(e.at),
      e.actor ?? '',
      ACTIONS[e.action] ?? e.action,
      { wrap: e.target ?? '' },
      { wrap: e.detail ?? '' },
    ]),
    'Nothing yet.',
  );
  // A full page means there may be more.
  $('older-audit').hidden = auditEntries.length === 0 || auditEntries.length % 100 !== 0;
}
const showError = (err) => {
  if (err.message !== 'logged out') $('error').textContent = err.message;
};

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
  $('setup-qr').replaceChildren(qrSvg(link.qr, 180));
  $('setup-result').hidden = false;

  $('sheet-name').textContent = link.author_name;
  $('sheet-service').textContent = link.service_url;
  $('sheet-user').textContent = link.username;
  $('sheet-vault').textContent = link.vault ? `, named ${link.vault}` : '';
  $('sheet-repo').textContent = PLUGIN_REPO;
  $('sheet-qr').replaceChildren(qrSvg(link.qr, 220));
  $('sheet-link').textContent = link.link;
  $('sheet-expires').textContent = when(link.expires_at);
  $('setup-result').scrollIntoView({ block: 'nearest' });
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

/** A table, or a quiet line when there are no rows. Cells are strings or nodes; {wrap} marks long text. */
function table(target, headers, rows, empty) {
  const box = $(target);
  box.replaceChildren();
  if (rows.length === 0) {
    box.append(el('p', { class: 'empty' }, empty));
    return;
  }
  const head = el('tr', {}, ...headers.map((h) => el('th', {}, h)));
  const body = rows.map((cells) =>
    el(
      'tr',
      {},
      ...cells.map((c) =>
        c && typeof c === 'object' && 'wrap' in c ? el('td', { class: 'wrap' }, c.wrap) : el('td', {}, c),
      ),
    ),
  );
  box.append(el('div', { class: 'table-wrap' }, el('table', {}, el('thead', {}, head), el('tbody', {}, ...body))));
}

/** A message for the next refresh to show, which otherwise clears the error line. */
let afterRefresh = '';
/** The account whose panel is open, by id. */
let openUser = null;
/** The admin's own username. */
let me = null;

async function refresh() {
  $('error').textContent = afterRefresh;
  afterRefresh = '';
  const [status, invites, setupLinks, users, sessions, overview, peers, about, audit] = await Promise.all([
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

  table(
    'invites',
    ['Created', 'By', 'Expires', 'State', ''],
    invites.map((i) => {
      const open = !i.used_by && i.expires_at >= now;
      return [
        when(i.created_at),
        i.created_by,
        when(i.expires_at),
        i.used_by ? `used by ${i.used_by}, ${when(i.used_at)}` : open ? state('open') : state('expired'),
        open ? button('Revoke', () => api('DELETE', `/invites/${i.id}`), 'danger', true) : '',
      ];
    }),
    'No invites yet.',
  );

  statusTiles(status.service);
  auditEntries = audit;
  auditTable();

  table(
    'setup-links',
    ['For', 'Vault', 'Created', 'By', 'Expires', 'State', ''],
    setupLinks.map((l) => {
      const open = !l.used_at && l.expires_at >= now;
      return [
        l.username,
        l.vault ?? '',
        when(l.created_at),
        l.created_by ?? '',
        when(l.expires_at),
        l.used_at ? `used on ${l.used_device}, ${when(l.used_at)}` : open ? state('open') : state('expired'),
        open ? button('Revoke', () => api('DELETE', `/admin/setup-links/${l.id}`), 'danger', true) : '',
      ];
    }),
    'No setup links yet.',
  );

  table(
    'users',
    ['User', 'Author', 'Role', 'Login', 'State', 'Since', ''],
    users.map((u) => [
      u.username,
      { wrap: `${u.author_name} <${u.author_email}>` },
      u.is_admin ? 'admin' : '',
      u.remote ? 'at their service' : u.has_password ? 'password' : 'setup links',
      state(u.state),
      when(u.created_at),
      el(
        'span',
        { class: 'row-actions' },
        u.remote
          ? ''
          : button(openUser === u.id ? 'Close' : 'Manage', () => {
              openUser = openUser === u.id ? null : u.id;
            }),
        u.state === 'active'
          ? u.is_admin
            ? ''
            : button('Disable', () => api('POST', `/admin/users/${u.id}/disable`), 'danger', true)
          : button('Enable', () => api('POST', `/admin/users/${u.id}/enable`)),
      ),
    ]),
    'No accounts.',
  );
  userPanel(
    users.find((u) => u.id === openUser),
    overview.vaults,
  );

  table(
    'sessions',
    ['User', 'Device', 'Plugin', 'Last used', 'Logged in', ''],
    sessions.map((s) => [
      s.username,
      s.current ? `${s.device_name} (this page)` : s.device_name,
      s.client_version ?? '',
      when(s.last_used_at),
      when(s.created_at),
      s.current ? '' : button('End', () => api('DELETE', `/admin/sessions/${s.id}`), 'danger', true),
    ]),
    'No sessions.',
  );

  table(
    'vaults',
    ['User', 'Vault', 'Repo', 'Shared folders'],
    overview.vaults.map((v) => [v.username, v.name, { wrap: v.repo ?? '(none)' }, String(v.shared_folders)]),
    'No vaults.',
  );

  table(
    'repos',
    ['Repo', 'Branch', 'Access', 'State', 'Size', 'Unsaved', 'Last fetch', 'Saves by itself', 'Owners'],
    overview.repos.map((r) => {
      const health = status.repos.find((h) => h.id === r.id) ?? {};
      const step = r.size_alert_step;
      const saves = r.autosave === 'idle' ? `after ${r.autosave_idle_minutes} min quiet` : (AUTOSAVE[r.autosave] ?? '');
      return [
        { wrap: r.state_detail ? `${r.url}\n${r.state_detail}` : r.url },
        r.branch,
        r.auth_kind,
        state(r.state),
        r.size_bytes != null && step ? `${size(r.size_bytes)} (alert every ${size(step)})` : size(r.size_bytes),
        health.unsaved == null ? '' : String(health.unsaved),
        health.last_fetch_at ? ago(health.last_fetch_at) : 'not since start',
        { wrap: health.autosave_failed_at ? `${saves}\nfailed ${ago(health.autosave_failed_at)}` : saves },
        { wrap: r.owners.join(', ') },
      ];
    }),
    'No repos.',
  );

  table(
    'shares',
    ['Folder', 'Repo', 'From', 'To', 'Mode', 'State', 'Since'],
    overview.shares.map((s) => [
      { wrap: s.path },
      { wrap: s.repo },
      s.shared_by,
      s.recipient,
      s.mode === 'rw' ? 'can edit' : 'read only',
      state(s.state),
      when(s.created_at),
    ]),
    'Nothing is shared.',
  );

  $('own-name').textContent = about.name;
  table(
    'peers',
    ['Service', 'URL', 'State', 'Since', ''],
    peers.map((p) => [
      p.name,
      { wrap: p.plain_http ? `${p.url}\nplain http: unencrypted` : p.url },
      state(p.state),
      when(p.created_at),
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
        : '',
    ]),
    'No peers.',
  );
}

/** The Status tiles: the service, its memory, connections and database snapshot. */
function statusTiles(s) {
  const tile = (title, ...lines) =>
    el('div', {}, el('dt', {}, title), el('dd', {}, ...lines.map((l) => el('div', {}, l))));
  const m = s.memory;
  const box = m.container;
  const containerLine =
    box.limit != null
      ? `container ${mib(box.current)} of ${mib(box.limit)} (${Math.round((box.current / box.limit) * 100)} %)`
      : box.current != null
        ? `container ${mib(box.current)}, no limit`
        : 'no container limit seen';
  const snap = s.snapshot;
  const late = snap?.at && Date.now() - Date.parse(snap.at) > 2 * snap.every_ms;
  const c = s.connections;
  $('status').replaceChildren(
    tile('Service', s.name, s.url, `schema ${s.schema_version}, Node ${s.node}`),
    tile('Running', `since ${when(s.started_at)}`, ago(s.started_at).replace(' ago', '')),
    tile(
      'Memory',
      `process ${mib(m.rss)}`,
      `heap ${mib(m.heap_used)} of ${mib(m.heap_total)}`,
      el('span', { class: box.limit && box.current / box.limit > 0.85 ? 'warning' : '' }, containerLine),
    ),
    tile(
      'Connections',
      ...(c
        ? [`${c.live.documents} live notes open`, `${c.live.sockets} live sockets`, `${c.events.sockets} event sockets`]
        : ['not counted here']),
    ),
    tile(
      'Database snapshot',
      ...(snap
        ? snap.at
          ? [el('span', { class: late ? 'warning' : '' }, `${ago(snap.at)}, ${when(snap.at)}`), size(snap.bytes)]
          : [el('span', { class: 'warning' }, 'none yet')]
        : ['off']),
    ),
    tile('Saves at night', s.autosave_hour == null ? 'off' : `at ${s.autosave_hour}:00, service time`),
  );
}

/** The open account's panel: setup links for it, and resetting its login. */
function userPanel(user, vaults) {
  const panel = $('user-panel');
  panel.replaceChildren();
  panel.hidden = !user;
  if (!user) {
    openUser = null;
    return;
  }
  panel.append(el('h3', {}, `${user.username}: ${user.author_name}`));
  if (user.state !== 'active') {
    panel.append(el('p', { class: 'muted' }, 'The account is disabled. Enable it to make setup links for it.'));
    return;
  }

  const select = el('select', { 'aria-label': 'Vault' }, el('option', { value: '' }, 'No vault: the device picks one'));
  for (const v of vaults.filter((v) => v.username === user.username)) {
    select.append(el('option', { value: String(v.id) }, v.name));
  }
  panel.append(
    el('p', { class: 'muted' }, 'A setup link logs in one more device of this account, once.'),
    el(
      'div',
      { class: 'actions' },
      select,
      button('New setup link', async () => {
        const vault = select.value ? Number(select.value) : null;
        showSetup(await api('POST', `/admin/users/${user.id}/setup-links`, { vault_id: vault }));
      }),
    ),
  );
  if (user.username !== me) {
    panel.append(
      el(
        'p',
        { class: 'muted' },
        'Reset login for a lost device or a password someone else knows: every session of the account ends, here and at peers, its password and open setup links stop working, and a new setup link shows.',
      ),
      el(
        'div',
        { class: 'actions' },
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

function showLogin(message = '') {
  token = null;
  store.set(null);
  $('app').hidden = true;
  $('who').hidden = true;
  $('login').hidden = false;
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
  $('who-name').textContent = me;
  $('login').hidden = true;
  $('who').hidden = false;
  $('app').hidden = false;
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

$('new-invite').addEventListener('click', async () => {
  try {
    const invite = await api('POST', '/invites');
    $('invite-token').textContent = invite.token;
    $('invite-expires').textContent = when(invite.expires_at);
    $('new-invite-result').hidden = false;
    await refresh();
  } catch (err) {
    showError(err);
  }
});

$('refresh').addEventListener('click', () => refresh().catch(showError));

$('older-audit').addEventListener('click', async () => {
  const last = auditEntries.at(-1);
  try {
    auditEntries = auditEntries.concat(await api('GET', `/admin/audit?before=${last.id}`));
    auditTable();
  } catch (err) {
    showError(err);
  }
});

$('new-account').addEventListener('click', () => {
  $('create-account').hidden = false;
  $('create-account').elements.username.focus();
});

$('cancel-account').addEventListener('click', () => {
  $('create-account').reset();
  $('create-account').hidden = true;
});

$('create-account').addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = new FormData(e.target);
  $('error').textContent = '';
  const body = { username: String(form.get('username')).trim(), author_name: String(form.get('author_name')).trim() };
  const email = String(form.get('author_email') ?? '').trim();
  const vault = String(form.get('vault') ?? '').trim();
  if (email) body.author_email = email;
  if (vault) body.vault = vault;
  if (form.get('is_admin')) body.is_admin = true;
  try {
    showSetup(await api('POST', '/admin/users', body));
    e.target.reset();
    e.target.hidden = true;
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

$('copy-invite').addEventListener('click', () => navigator.clipboard.writeText($('invite-token').textContent));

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

$('redeem-peer').addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = new FormData(e.target);
  $('error').textContent = '';
  try {
    await api('POST', '/admin/peers', { url: form.get('url'), code: form.get('code') });
    e.target.reset();
    await refresh();
  } catch (err) {
    showError(err);
  }
});

if (token) showApp().catch(() => showLogin());
else showLogin();
