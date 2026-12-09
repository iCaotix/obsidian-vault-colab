// The admin page (design doc: Accounts, admin page). Plain DOM, no
// libraries; every value goes in through textContent. The session token is
// kept in sessionStorage, so it ends with the tab.

const KEY = 'vault-colab-admin-token';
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
  if (res.status === 401 && path !== '/login') {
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
          if (err.message !== 'logged out') $('error').textContent = err.message;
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

async function refresh() {
  $('error').textContent = afterRefresh;
  afterRefresh = '';
  const [invites, users, sessions, overview, peers, about] = await Promise.all([
    api('GET', '/admin/invites'),
    api('GET', '/admin/users'),
    api('GET', '/admin/sessions'),
    api('GET', '/admin/overview'),
    api('GET', '/admin/peers'),
    api('GET', '/federation/v1/about'),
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

  table(
    'users',
    ['User', 'Author', 'Role', 'State', 'Since', ''],
    users.map((u) => [
      u.username,
      { wrap: `${u.author_name} <${u.author_email}>` },
      u.is_admin ? 'admin' : '',
      state(u.state),
      when(u.created_at),
      u.state === 'active'
        ? u.is_admin
          ? ''
          : button('Disable', () => api('POST', `/admin/users/${u.id}/disable`), 'danger', true)
        : button('Enable', () => api('POST', `/admin/users/${u.id}/enable`)),
    ]),
    'No accounts.',
  );

  table(
    'sessions',
    ['User', 'Device', 'Last used', 'Logged in', ''],
    sessions.map((s) => [
      s.username,
      s.current ? `${s.device_name} (this page)` : s.device_name,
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
    ['Repo', 'Branch', 'Access', 'State', 'Size', 'Owners'],
    overview.repos.map((r) => [
      { wrap: r.state_detail ? `${r.url}\n${r.state_detail}` : r.url },
      r.branch,
      r.auth_kind,
      state(r.state),
      size(r.size_bytes),
      { wrap: r.owners.join(', ') },
    ]),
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

function showLogin(message = '') {
  token = null;
  store.set(null);
  $('app').hidden = true;
  $('who').hidden = true;
  $('login').hidden = false;
  $('login-error').textContent = message;
}

async function showApp() {
  const me = await api('GET', '/me');
  if (!me.user.is_admin) {
    await api('POST', '/logout').catch(() => {});
    showLogin('This page is for the admin only.');
    return;
  }
  $('who-name').textContent = me.user.username;
  $('login').hidden = true;
  $('who').hidden = false;
  $('app').hidden = false;
  await refresh();
}

$('login').addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = new FormData(e.target);
  $('login-error').textContent = '';
  try {
    const res = await api('POST', '/login', {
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
    if (err.message !== 'logged out') $('error').textContent = err.message;
  }
});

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
    if (err.message !== 'logged out') $('error').textContent = err.message;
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
    if (err.message !== 'logged out') $('error').textContent = err.message;
  }
});

if (token) showApp().catch(() => showLogin());
else showLogin();
