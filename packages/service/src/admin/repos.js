// @ts-check

/** @import { AdminOverview, AdminStatus, AdminUserInfo, RepoInfo } from '@vault-colab/shared' */
import { ApiError, api } from './api.js';
import { $, ago, el, size, state } from './dom.js';
import { button, closeForm, dropdown, list, manage, openForm, panel, row, showError, warningLine } from './ui.js';
import { view } from './view.js';

// The Repos page: every repo with its health, the panel of one the admin
// owns (its key, verifying, moving, owners, disconnecting), and connecting one.

/** @type {Record<string, string>} */
const AUTOSAVE = {
  night: 'saves by itself at night',
  idle: 'saves by itself when quiet',
  off: 'never saves by itself',
};

/**
 * @param {AdminOverview['repos']} repos every repo
 * @param {AdminStatus['repos']} healths each repo's health
 * @param {RepoInfo[]} ownRepos the repos the admin owns
 * @param {AdminUserInfo[]} users
 */
export function render(repos, healths, ownRepos, users) {
  list(
    'repos',
    repos.map((r) => {
      const health = healths.find((h) => h.id === r.id);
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
            health?.unsaved == null ? null : `${health.unsaved} unsaved`,
            health?.last_fetch_at ? `fetched ${ago(health.last_fetch_at)}` : 'not fetched since the start',
            saves,
          ]
            .filter(Boolean)
            .join(' · '),
          `owners: ${r.owners.join(', ')}`,
          r.state_detail ? warningLine(r.state_detail) : null,
          health?.autosave_failed_at ? warningLine(`saving by itself failed ${ago(health.autosave_failed_at)}`) : null,
        ],
        state(r.state),
        ownRepos.some((m) => m.id === r.id)
          ? manage(view.openRepo === r.id, () => (view.openRepo = view.openRepo === r.id ? null : r.id))
          : null,
      );
    }),
    'No repos.',
  );
  repoPanel(
    ownRepos.find((r) => r.id === view.openRepo),
    users,
  );
}

/**
 * The open repo's panel, for a repo the admin owns: key, verify, move, owners, disconnect.
 * @param {RepoInfo | undefined} repo
 * @param {AdminUserInfo[]} users
 */
function repoPanel(repo, users) {
  if (!repo) {
    $('repo-panel').hidden = true;
    view.openRepo = null;
    return;
  }
  const rows = [];
  const verify = [
    button('Verify', async () => {
      try {
        await api('POST', `/repos/${repo.id}/verify`);
        view.historyMismatch = null;
      } catch (err) {
        if (!(err instanceof ApiError) || err.code !== 'history_mismatch') throw err;
        // Shown with the button that takes it anyway.
        view.historyMismatch = repo.id;
        view.afterRefresh = err.message;
      }
    }),
  ];
  if (view.historyMismatch === repo.id) {
    verify.push(
      button(
        'Take the different history',
        async () => {
          await api('POST', `/repos/${repo.id}/verify`, { accept_history: true });
          view.historyMismatch = null;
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
        button('Copy key', () => navigator.clipboard.writeText(repo.public_key ?? '')),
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
        /** @type {Record<string, string>} */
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
        o === view.me ? `${o} (you)` : o,
        o === view.me ? 'Leaving hands the repo to its other owners.' : 'Owner',
        button(
          o === view.me ? 'Leave' : 'Remove',
          async () => {
            await api('DELETE', `/repos/${repo.id}/owners/${encodeURIComponent(o)}`);
            if (o === view.me) view.openRepo = null;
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
          view.openRepo = null;
        },
        'danger',
        true,
      ),
    ),
  );
  panel('repo-panel', repo.url, () => (view.openRepo = null), rows);
}

/** @param {() => Promise<void>} refresh */
export function wire(refresh) {
  const form = $('connect-repo', HTMLFormElement);
  $('new-repo').addEventListener('click', () => openForm('connect-repo', 'new-repo'));
  $('cancel-repo').addEventListener('click', () => closeForm('connect-repo', 'new-repo'));
  /** @type {HTMLSelectElement} */ (form.elements.namedItem('auth_kind')).addEventListener('change', (e) => {
    const kind = /** @type {HTMLSelectElement} */ (e.target).value;
    for (const item of /** @type {NodeListOf<HTMLElement>} */ (
      document.querySelectorAll('#connect-repo .https-only')
    )) {
      item.hidden = kind !== 'https';
    }
  });
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const data = new FormData(form);
    /** @type {Record<string, unknown>} */
    const body = {
      url: String(data.get('url')).trim(),
      branch: String(data.get('branch')).trim(),
      auth_kind: data.get('auth_kind'),
    };
    if (body.auth_kind === 'https') Object.assign(body, { username: data.get('username'), token: data.get('token') });
    try {
      const repo = await api('POST', '/repos', body);
      closeForm('connect-repo', 'new-repo');
      view.openRepo = repo.id;
      // An SSH repo needs its deploy key on the host first; the panel shows it.
      if (repo.auth_kind !== 'ssh') {
        await api('POST', `/repos/${repo.id}/verify`).catch((err) => {
          view.afterRefresh = err.message;
        });
      }
      await refresh();
    } catch (err) {
      showError(err);
    }
  });
}
