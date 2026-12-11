// @ts-check

/** @import { AdminUserInfo, AdminVaultInfo, RepoInfo } from '@vault-colab/shared' */
import { api } from './api.js';
import { $, el } from './dom.js';
import { button, closeForm, dropdown, list, manage, openForm, panel, row, showError } from './ui.js';
import { view } from './view.js';

// The Vaults page: every vault, the panel of the one open (its name, its
// repo, deleting it while it is empty), and creating one for an account.

/**
 * @param {AdminVaultInfo[]} vaults
 * @param {RepoInfo[]} ownRepos the repos the admin owns
 * @param {AdminUserInfo[]} users
 */
export function render(vaults, ownRepos, users) {
  list(
    'vaults',
    vaults.map((v) =>
      row(
        v.name,
        [
          `of ${v.username}`,
          `${v.repo ?? 'no repo'} · ${v.shared_folders} shared folder${v.shared_folders === 1 ? '' : 's'}`,
        ],
        v.remote
          ? null
          : manage(view.openVault === v.id, () => (view.openVault = view.openVault === v.id ? null : v.id)),
      ),
    ),
    'No vaults.',
  );
  vaultPanel(
    vaults.find((v) => v.id === view.openVault),
    ownRepos,
  );
  userOptions(users);
}

/**
 * The local, active accounts as options of the new vault's form, keeping the one chosen.
 * @param {AdminUserInfo[]} users
 */
function userOptions(users) {
  const select = /** @type {HTMLSelectElement} */ ($('create-vault', HTMLFormElement).elements.namedItem('user'));
  const chosen = select.value;
  select.replaceChildren(
    ...users
      .filter((u) => !u.remote && u.state === 'active')
      .map((u) => el('option', { value: String(u.id) }, u.username)),
  );
  if (chosen) select.value = chosen;
}

/**
 * The open vault's panel: its name, its repo, and deleting it while it is empty.
 * @param {AdminVaultInfo | undefined} vault
 * @param {RepoInfo[]} ownRepos
 */
function vaultPanel(vault, ownRepos) {
  if (!vault) {
    $('vault-panel').hidden = true;
    view.openVault = null;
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
              view.openVault = null;
            },
            'danger',
            true,
          ),
        )
      : row('Delete vault', 'A vault with a repo or shared folders is deleted by its user.'),
  ];
  panel('vault-panel', `${vault.username}: ${vault.name}`, () => (view.openVault = null), rows);
}

/** @param {() => Promise<void>} refresh */
export function wire(refresh) {
  $('new-vault').addEventListener('click', () => openForm('create-vault', 'new-vault'));
  $('cancel-vault').addEventListener('click', () => closeForm('create-vault', 'new-vault'));
  $('create-vault').addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = new FormData($('create-vault', HTMLFormElement));
    try {
      const vault = await api('POST', `/admin/users/${form.get('user')}/vaults`, {
        name: String(form.get('name')).trim(),
      });
      closeForm('create-vault', 'new-vault');
      view.openVault = vault.id;
      await refresh();
    } catch (err) {
      showError(err);
    }
  });
}
