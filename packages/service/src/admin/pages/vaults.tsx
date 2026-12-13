import type { AdminUserInfo, AdminVaultInfo, RepoInfo } from '@vault-colab/shared';
import { useState } from 'preact/hooks';
import type * as S from '../../http/schemas.ts';
import { api, type Body } from '../api.ts';
import { Action, Dropdown, Field, FormGroup, Group, Items, Manage, Panel, Row, useApp } from '../ui.tsx';

// The Vaults page: all the vaults, the panel of the open vault, and the form
// for a new vault of an account. The panel has the name, the repo, and the
// deletion while the vault is empty.

export function VaultsPage(props: { vaults: AdminVaultInfo[]; ownRepos: RepoInfo[]; users: AdminUserInfo[] }) {
  const { refresh, showError } = useApp();
  const [creating, setCreating] = useState(false);
  const [open, setOpen] = useState<number | null>(null);
  const openVault = props.vaults.find((v) => v.id === open);

  const create = async (form: FormData) => {
    const body: Body<typeof S.NameBody> = { name: String(form.get('name')).trim() };
    try {
      const vault = await api<{ id: number }>('POST', `/admin/users/${form.get('user')}/vaults`, body);
      setCreating(false);
      setOpen(vault.id);
      await refresh();
    } catch (err) {
      showError(err);
    }
  };

  return (
    <>
      {creating ? (
        <FormGroup
          title="New vault"
          submit="Create vault"
          cta
          onCancel={() => setCreating(false)}
          onSubmit={create}
          desc="A vault for a user, before their first device. A setup link for the vault connects the device to it."
        >
          <Row name="For">
            <Dropdown name="user" required aria-label="For">
              {props.users
                .filter((u) => !u.remote && u.state === 'active')
                .map((u) => (
                  <option key={u.id} value={String(u.id)}>
                    {u.username}
                  </option>
                ))}
            </Dropdown>
          </Row>
          <Field name="name" label="Name" placeholder="e.g. Notes" required />
        </FormGroup>
      ) : null}
      <Group
        title="Vaults"
        controls={
          creating ? null : (
            <button type="button" class="mod-cta" onClick={() => setCreating(true)}>
              Create vault
            </button>
          )
        }
      >
        <Items empty="There are no vaults.">
          {props.vaults.map((v) => (
            <Row
              key={v.id}
              name={v.name}
              desc={[
                `of ${v.username}`,
                `${v.repo ?? 'no repo'} · ${v.shared_folders} shared folder${v.shared_folders === 1 ? '' : 's'}`,
              ]}
            >
              {v.remote ? null : <Manage open={open === v.id} onClick={() => setOpen(open === v.id ? null : v.id)} />}
            </Row>
          ))}
        </Items>
      </Group>
      {openVault ? (
        <VaultPanel key={openVault.id} vault={openVault} ownRepos={props.ownRepos} onClose={() => setOpen(null)} />
      ) : null}
    </>
  );
}

/** The panel of the open vault: its name, its repo, and its deletion while it is empty. */
function VaultPanel(props: { vault: AdminVaultInfo; ownRepos: RepoInfo[]; onClose: () => void }) {
  const { vault, ownRepos } = props;
  const [name, setName] = useState(vault.name);
  const [repo, setRepo] = useState(vault.repo_id ? String(vault.repo_id) : '');
  const notMine = vault.repo_id !== null && !ownRepos.some((r) => r.id === vault.repo_id);
  const rename: Body<typeof S.NameBody> = { name: name.trim() };
  const setRoot: Body<typeof S.RootBody> = { repo_id: repo ? Number(repo) : null };

  return (
    <Panel title={`${vault.username}: ${vault.name}`} onClose={props.onClose}>
      <Row name="Name">
        <input
          aria-label="Vault name"
          autocomplete="off"
          value={name}
          onInput={(e) => setName(e.currentTarget.value)}
        />
        <Action label="Rename" action={() => api('PATCH', `/admin/vaults/${vault.id}`, rename)} />
      </Row>
      <Row
        name="Repo"
        desc={[
          'Select the repo of the vault from the repos that you own. Without a repo, only the folders that are shared with the user sync.',
          `If you set a repo, ${vault.username} becomes an owner of it, with all the rights that you have. They can read and change all files, share folders, and change the location and the credential of the repo. They can also remove other owners, and they can remove you. The repo also contains the plugins of the vault. Thus its owners can change the code that Obsidian runs on the devices of all owners.`,
        ]}
      >
        <Dropdown aria-label="Repo" value={repo} onChange={(e) => setRepo(e.currentTarget.value)}>
          <option value="">No repo</option>
          {ownRepos.map((r) => (
            <option key={r.id} value={String(r.id)}>
              {`${r.url} (${r.branch})`}
            </option>
          ))}
          {notMine ? (
            <option value={String(vault.repo_id)} disabled>
              {`${vault.repo} (not yours)`}
            </option>
          ) : null}
        </Dropdown>
        <Action
          label="Set repo"
          action={() => api('PUT', `/admin/vaults/${vault.id}/root`, setRoot)}
          cls="mod-cta"
          confirm
        />
      </Row>
      {vault.mounts === 0 ? (
        <Row name="Delete vault" desc="Only if the vault has no repo and no shared folders.">
          <Action
            label="Delete vault"
            action={async () => {
              await api('DELETE', `/admin/vaults/${vault.id}`);
              props.onClose();
            }}
            cls="danger"
            confirm
          />
        </Row>
      ) : (
        <Row name="Delete vault" desc="If a vault has a repo or shared folders, its user must delete it." />
      )}
    </Panel>
  );
}
