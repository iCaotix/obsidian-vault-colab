import type { AdminOverview, AdminStatus, AdminUserInfo, RepoInfo } from '@vault-colab/shared';
import { useState } from 'preact/hooks';
import type * as S from '../../http/schemas.ts';
import { ApiError, api, type Body } from '../api.ts';
import { ago, dots, size } from '../format.ts';
import {
  Action,
  copy,
  Dropdown,
  Field,
  FormGroup,
  Group,
  Items,
  Manage,
  Panel,
  Row,
  State,
  useApp,
  Warning,
} from '../ui.tsx';

// The Repos page: every repo with its health, the panel of one the admin
// owns (its key, verifying, moving, owners, disconnecting), and connecting one.

const AUTOSAVE: Record<string, string> = {
  night: 'saves by itself at night',
  idle: 'saves by itself when quiet',
  off: 'never saves by itself',
};

export function ReposPage(props: {
  repos: AdminOverview['repos'];
  healths: AdminStatus['repos'];
  ownRepos: RepoInfo[];
  users: AdminUserInfo[];
}) {
  const { refresh, notify, showError } = useApp();
  const [connecting, setConnecting] = useState(false);
  // Which access the form asks about; the submitted form says itself which one it is.
  const [kind, setKind] = useState('ssh');
  const [open, setOpen] = useState<number | null>(null);
  const openRepo = props.ownRepos.find((r) => r.id === open);

  const connect = async (form: FormData) => {
    const text = (name: string) => String(form.get(name) ?? '').trim();
    const body: Body<typeof S.RepoBody> = {
      url: text('url'),
      branch: text('branch'),
      auth_kind: text('auth_kind') as Body<typeof S.RepoBody>['auth_kind'],
    };
    if (body.auth_kind === 'https') {
      Object.assign(body, { username: text('username'), token: String(form.get('token') ?? '') });
    }
    try {
      const repo = await api<RepoInfo>('POST', '/repos', body);
      setConnecting(false);
      setKind('ssh');
      setOpen(repo.id);
      // An SSH repo needs its deploy key on the host first; the panel shows it.
      if (repo.auth_kind !== 'ssh') {
        await api('POST', `/repos/${repo.id}/verify`).catch((err: Error) => notify(err.message));
      }
      await refresh();
    } catch (err) {
      showError(err);
    }
  };

  return (
    <>
      {connecting ? (
        <FormGroup
          title="Connect a repo"
          submit="Connect"
          cta
          onCancel={() => {
            setConnecting(false);
            setKind('ssh');
          }}
          onSubmit={connect}
          desc="You become the repo's owner, and can then set it as someone's vault repo and leave it to them."
        >
          <Field
            name="url"
            label="Clone URL"
            class="mod-wide"
            required
            placeholder="git@git.example.org:anna/notes.git"
          />
          <Field name="branch" label="Branch" defaultValue="main" required />
          <Row
            name="Access"
            desc="An SSH deploy key, which the service makes, is recommended. An HTTPS token should be limited to this one repo."
          >
            <Dropdown
              name="auth_kind"
              aria-label="Access"
              value={kind}
              onChange={(e) => setKind(e.currentTarget.value)}
            >
              <option value="ssh">SSH deploy key</option>
              <option value="https">HTTPS username and token</option>
              <option value="none">Local path, no credential (tests only)</option>
            </Dropdown>
          </Row>
          {kind === 'https' ? (
            <>
              <Field name="username" label="Username" />
              <Field name="token" label="Token" type="password" />
            </>
          ) : null}
        </FormGroup>
      ) : null}
      <Group
        title="Repos"
        controls={
          connecting ? null : (
            <button type="button" class="mod-cta" onClick={() => setConnecting(true)}>
              Connect a repo
            </button>
          )
        }
      >
        <Items empty="No repos.">
          {props.repos.map((r) => {
            const health = props.healths.find((h) => h.id === r.id);
            return (
              <Row
                key={r.id}
                name={r.url}
                desc={[
                  dots(
                    r.branch,
                    r.auth_kind,
                    r.size_bytes != null && `${size(r.size_bytes)} (alert every ${size(r.size_alert_step)})`,
                  ),
                  dots(
                    health?.unsaved != null && `${health.unsaved} unsaved`,
                    health?.last_fetch_at ? `fetched ${ago(health.last_fetch_at)}` : 'not fetched since the start',
                    r.autosave === 'idle'
                      ? `saves by itself after ${r.autosave_idle_minutes} min quiet`
                      : AUTOSAVE[r.autosave],
                  ),
                  `owners: ${r.owners.join(', ')}`,
                  r.state_detail ? <Warning>{r.state_detail}</Warning> : null,
                  health?.autosave_failed_at ? (
                    <Warning>{`saving by itself failed ${ago(health.autosave_failed_at)}`}</Warning>
                  ) : null,
                ]}
              >
                <State of={r.state} />
                {props.ownRepos.some((m) => m.id === r.id) ? (
                  <Manage open={open === r.id} onClick={() => setOpen(open === r.id ? null : r.id)} />
                ) : null}
              </Row>
            );
          })}
        </Items>
      </Group>
      {openRepo ? (
        <RepoPanel key={openRepo.id} repo={openRepo} users={props.users} onClose={() => setOpen(null)} />
      ) : null}
    </>
  );
}

/** The open repo's panel, for a repo the admin owns: key, verify, move, owners, disconnect. */
function RepoPanel(props: { repo: RepoInfo; users: AdminUserInfo[]; onClose: () => void }) {
  const { me, notify } = useApp();
  const { repo } = props;
  const https = repo.auth_kind === 'https';
  // A verify that found a history without the head the service last saw: shown with the button that takes it anyway.
  const [mismatch, setMismatch] = useState(false);
  const [url, setUrl] = useState(repo.url);
  const [branch, setBranch] = useState(repo.branch);
  const [username, setUsername] = useState('');
  const [secret, setSecret] = useState('');
  const candidates = props.users.filter((u) => !u.remote && u.state === 'active' && !repo.owners.includes(u.username));
  const [owner, setOwner] = useState('');
  const newOwner = owner || candidates[0]?.username || '';

  const verify = async () => {
    try {
      await api('POST', `/repos/${repo.id}/verify`);
      setMismatch(false);
    } catch (err) {
      if (!(err instanceof ApiError) || err.code !== 'history_mismatch') throw err;
      setMismatch(true);
      notify(err.message);
    }
  };
  const save = async () => {
    const change: Body<typeof S.PatchRepoBody> = {};
    if (url.trim() !== repo.url) change.url = url.trim();
    if (branch.trim() !== repo.branch) change.branch = branch.trim();
    if (https && secret) Object.assign(change, { username: username.trim(), token: secret });
    if (Object.keys(change).length > 0) await api('PATCH', `/repos/${repo.id}`, change);
  };

  return (
    <Panel title={repo.url} onClose={props.onClose}>
      <Row
        name={
          <span>
            State: <State of={repo.state} />
          </span>
        }
        desc={
          repo.state_detail ? (
            <Warning>{repo.state_detail}</Warning>
          ) : (
            'Verify clones the repo and checks that it can push.'
          )
        }
      >
        <Action label="Verify" action={verify} />
        {mismatch ? (
          <Action
            label="Take the different history"
            action={async () => {
              const body: Body<typeof S.VerifyBody> = { accept_history: true };
              await api('POST', `/repos/${repo.id}/verify`, body);
              setMismatch(false);
            }}
            cls="danger"
            confirm
          />
        ) : null}
      </Row>
      {repo.auth_kind === 'ssh' && repo.public_key ? (
        <Row
          name="Deploy key"
          desc={[
            'Add it on the Git host as a deploy key with write access, then verify.',
            <code>{repo.public_key}</code>,
          ]}
        >
          <button type="button" onClick={() => copy(repo.public_key ?? '')}>
            Copy key
          </button>
          <Action
            label="Rotate key"
            action={() =>
              api('PATCH', `/repos/${repo.id}`, { rotate_key: true } satisfies Body<typeof S.PatchRepoBody>)
            }
            cls="danger"
            confirm
          />
        </Row>
      ) : null}
      <Row
        name="Clone URL"
        desc={
          {
            https: 'A repo on another host needs its username and token again.',
            ssh: 'A moved repo keeps its deploy key, to add on the new host.',
            none: null,
          }[repo.auth_kind]
        }
      >
        <input
          aria-label="Clone URL"
          autocomplete="off"
          class="mod-wide"
          value={url}
          onInput={(e) => setUrl(e.currentTarget.value)}
        />
      </Row>
      <Row name="Branch">
        <input
          aria-label="Branch"
          autocomplete="off"
          value={branch}
          onInput={(e) => setBranch(e.currentTarget.value)}
        />
      </Row>
      {https ? (
        <Row name="Username and token" desc="Replace the token, or give it again for a new host.">
          <input
            placeholder="username"
            aria-label="Username"
            autocomplete="off"
            value={username}
            onInput={(e) => setUsername(e.currentTarget.value)}
          />
          <input
            type="password"
            placeholder="new token"
            aria-label="Token"
            autocomplete="off"
            value={secret}
            onInput={(e) => setSecret(e.currentTarget.value)}
          />
        </Row>
      ) : null}
      <Row name="" desc="It is unverified until verified again.">
        <Action label="Save" action={save} />
      </Row>
      {repo.owners.map((o) => (
        <Row
          key={o}
          name={o === me ? `${o} (you)` : o}
          desc={o === me ? 'Leaving hands the repo to its other owners.' : 'Owner'}
        >
          <Action
            label={o === me ? 'Leave' : 'Remove'}
            action={async () => {
              await api('DELETE', `/repos/${repo.id}/owners/${encodeURIComponent(o)}`);
              if (o === me) props.onClose();
            }}
            cls="danger"
            confirm
          />
        </Row>
      ))}
      {candidates.length > 0 ? (
        <Row name="Add an owner" desc="Owners each have every right on the repo, its plugins included.">
          <Dropdown aria-label="New owner" value={newOwner} onChange={(e) => setOwner(e.currentTarget.value)}>
            {candidates.map((u) => (
              <option key={u.id} value={u.username}>
                {u.username}
              </option>
            ))}
          </Dropdown>
          <Action
            label="Add owner"
            action={() =>
              api('POST', `/repos/${repo.id}/owners`, { username: newOwner } satisfies Body<typeof S.OwnerBody>)
            }
            confirm
          />
        </Row>
      ) : null}
      <Row
        name="Disconnect"
        desc="Needs every shared folder of the repo stopped and its unsaved files saved; the repo on its host stays."
      >
        <Action
          label="Disconnect"
          action={async () => {
            await api('DELETE', `/repos/${repo.id}`);
            props.onClose();
          }}
          cls="danger"
          confirm
        />
      </Row>
    </Panel>
  );
}
