import type { AdminUserInfo, AdminVaultInfo, SetupLinkInfo } from '@vault-colab/shared';
import { useState } from 'preact/hooks';
import type * as S from '../../http/schemas.ts';
import { api, type Body } from '../api.ts';
import { dots, when } from '../format.ts';
import { SetupResult } from '../setup.tsx';
import { Action, Dropdown, Field, FormGroup, Group, Items, Manage, Panel, Row, State, Toggle, useApp } from '../ui.tsx';

// The Accounts page: the new setup link, all the accounts, the panel of the
// open account, and the form for a new account. The panel has the author, the
// setup links, the reset of the login and the deletion.

export function AccountsPage(props: {
  users: AdminUserInfo[];
  vaults: AdminVaultInfo[];
  setupLink: SetupLinkInfo | null;
  onSetupDone: () => void;
}) {
  const { refresh, showSetup, showError } = useApp();
  const [creating, setCreating] = useState(false);
  const [open, setOpen] = useState<number | null>(null);
  const openUser = props.users.find((u) => u.id === open);

  const create = async (form: FormData) => {
    const text = (name: string) => String(form.get(name) ?? '').trim();
    const body: Body<typeof S.CreateUserBody> = { username: text('username'), author_name: text('author_name') };
    if (text('author_email')) body.author_email = text('author_email');
    if (text('vault')) body.vault = text('vault');
    if (form.get('is_admin')) body.is_admin = true;
    try {
      showSetup(await api<SetupLinkInfo>('POST', '/admin/users', body));
      setCreating(false);
      await refresh();
    } catch (err) {
      showError(err);
    }
  };

  return (
    <>
      {props.setupLink ? <SetupResult link={props.setupLink} onClose={props.onSetupDone} /> : null}
      {creating ? (
        <FormGroup
          title="New account"
          submit="Create account"
          cta
          onCancel={() => setCreating(false)}
          onSubmit={create}
          desc="The account gets no password. Its setup link logs in its first device. Each additional device must have its own link."
        >
          <Field
            name="username"
            label="Username"
            desc="Letters, digits, . _ and -. Peers identify the account by this name."
            required
            autoFocus
          />
          <Field name="author_name" label="Name" desc="The author of the commits of this account." required />
          <Field
            name="author_email"
            label="Email for commits"
            desc="If the field is empty, the account gets a noreply address of this service."
            type="email"
          />
          <Field
            name="vault"
            label="First vault"
            desc="Optional. The setup link then connects the device to this vault."
            placeholder="e.g. Notes"
          />
          <Row name="Admin" desc="This user can use this page.">
            <Toggle label="Admin" name="is_admin" />
          </Row>
        </FormGroup>
      ) : null}
      <Group
        title="Accounts"
        controls={
          creating ? null : (
            <button type="button" class="mod-cta" onClick={() => setCreating(true)}>
              Create account
            </button>
          )
        }
      >
        <Items empty="No accounts.">
          {props.users.map((u) => (
            <Row
              key={u.id}
              name={u.username}
              desc={[
                `${u.author_name} <${u.author_email}>`,
                dots(
                  u.is_admin ? 'admin' : null,
                  u.remote
                    ? 'logs in at a different service'
                    : u.has_password
                      ? 'logs in with a password'
                      : 'logs in with setup links',
                  `since ${when(u.created_at)}`,
                ),
              ]}
            >
              <State of={u.state} />
              {u.remote ? null : <Manage open={open === u.id} onClick={() => setOpen(open === u.id ? null : u.id)} />}
              {u.state !== 'active' ? (
                <Action label="Enable" action={() => api('POST', `/admin/users/${u.id}/enable`)} />
              ) : u.is_admin ? null : (
                <Action
                  label="Disable"
                  action={() => api('POST', `/admin/users/${u.id}/disable`)}
                  cls="danger"
                  confirm
                />
              )}
            </Row>
          ))}
        </Items>
      </Group>
      {openUser ? (
        <UserPanel key={openUser.id} user={openUser} vaults={props.vaults} onClose={() => setOpen(null)} />
      ) : null}
    </>
  );
}

/** The panel of the open account: its author, its setup links, the reset of its login, and its deletion. */
function UserPanel(props: { user: AdminUserInfo; vaults: AdminVaultInfo[]; onClose: () => void }) {
  const { me, showSetup } = useApp();
  const { user } = props;
  const self = user.username === me;
  const [name, setName] = useState(user.author_name);
  const [email, setEmail] = useState(user.author_email);
  const [admin, setAdmin] = useState(Boolean(user.is_admin));
  const [vault, setVault] = useState('');
  const change: Body<typeof S.PatchUserBody> = {
    author_name: name.trim(),
    author_email: email.trim(),
    is_admin: admin,
  };

  return (
    <Panel title={`${user.username}: ${user.author_name}`} onClose={props.onClose}>
      <Row name="Name" desc="The author of the commits that this account makes from now on.">
        <input aria-label="Name" autocomplete="off" value={name} onInput={(e) => setName(e.currentTarget.value)} />
      </Row>
      <Row name="Email for commits">
        <input
          aria-label="Email"
          type="email"
          autocomplete="off"
          value={email}
          onInput={(e) => setEmail(e.currentTarget.value)}
        />
      </Row>
      <Row name="Admin" desc={self ? 'You cannot remove your own admin role.' : 'This user can use this page.'}>
        <Toggle label="Admin" checked={admin} disabled={self} onChange={setAdmin} />
      </Row>
      <Row name="">
        <Action label="Save" action={() => api('PATCH', `/admin/users/${user.id}`, change)} />
      </Row>
      {user.state !== 'active' ? (
        <Row
          name="Delete account"
          desc="This also deletes its vaults, its ownerships and the shares to it. Activity keeps its name. You cannot delete the account while it is the only owner of a repo, has open shared folders, or has folders from users of peers. To make setup links for the account, enable it."
        >
          <Action
            label="Delete account"
            action={async () => {
              await api('DELETE', `/admin/users/${user.id}`);
              props.onClose();
            }}
            cls="danger"
            confirm
          />
        </Row>
      ) : (
        <>
          <Row
            name="New setup link"
            desc="Logs in one more device of this account, one time, and connects it to the vault that you select here."
          >
            <Dropdown aria-label="Vault" value={vault} onChange={(e) => setVault(e.currentTarget.value)}>
              <option value="">The device asks for a vault</option>
              {props.vaults
                .filter((v) => v.username === user.username)
                .map((v) => (
                  <option key={v.id} value={String(v.id)}>
                    {v.name}
                  </option>
                ))}
            </Dropdown>
            <Action
              label="New setup link"
              action={async () => {
                const body: Body<typeof S.SetupLinkBody> = { vault_id: vault ? Number(vault) : null };
                showSetup(await api<SetupLinkInfo>('POST', `/admin/users/${user.id}/setup-links`, body));
              }}
            />
          </Row>
          {self ? null : (
            <Row
              name="Reset login"
              desc="For a lost device, or if a different person knows the password. This ends all the sessions of the account, here and at peers. Its password and its open setup links are no longer valid, and a new setup link shows."
            >
              <Action
                label="Reset login"
                action={async () => {
                  const body: Body<typeof S.SetupLinkBody> = { reset: true };
                  showSetup(await api<SetupLinkInfo>('POST', `/admin/users/${user.id}/setup-links`, body));
                }}
                cls="danger"
                confirm
              />
            </Row>
          )}
        </>
      )}
    </Panel>
  );
}
