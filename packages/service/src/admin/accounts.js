// @ts-check

/** @import { AdminUserInfo, AdminVaultInfo } from '@vault-colab/shared' */
import { api } from './api.js';
import { $, el, state, when } from './dom.js';
import { showSetup } from './setup.js';
import { button, closeForm, dropdown, list, manage, openForm, panel, row, showError, toggleSwitch } from './ui.js';
import { view } from './view.js';

// The Accounts page: every account, the panel of the one open (its author,
// setup links, resetting its login, deleting it), and creating one.

/**
 * @param {AdminUserInfo[]} users
 * @param {AdminVaultInfo[]} vaults
 */
export function render(users, vaults) {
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
        u.remote ? null : manage(view.openUser === u.id, () => (view.openUser = view.openUser === u.id ? null : u.id)),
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
    users.find((u) => u.id === view.openUser),
    vaults,
  );
}

/**
 * The open account's panel: its author, setup links for it, resetting its login, deleting it.
 * @param {AdminUserInfo | undefined} user
 * @param {AdminVaultInfo[]} vaults
 */
function userPanel(user, vaults) {
  if (!user) {
    $('user-panel').hidden = true;
    view.openUser = null;
    return;
  }
  const me = view.me;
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
            view.openUser = null;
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
  panel('user-panel', `${user.username}: ${user.author_name}`, () => (view.openUser = null), rows);
}

/** @param {() => Promise<void>} refresh */
export function wire(refresh) {
  $('new-account').addEventListener('click', () => openForm('create-account', 'new-account'));
  $('cancel-account').addEventListener('click', () => closeForm('create-account', 'new-account'));
  $('create-account').addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = new FormData($('create-account', HTMLFormElement));
    /** @type {{ username: string; author_name: string; author_email?: string; vault?: string; is_admin?: boolean }} */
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
}
