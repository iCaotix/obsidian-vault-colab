import type { AdminInviteInfo, AdminSetupLinkInfo, InviteResponse } from '@vault-colab/shared';
import { useState } from 'preact/hooks';
import type * as S from '../../http/schemas.ts';
import { api, type Body } from '../api.ts';
import { when } from '../format.ts';
import { Action, copy, Group, Items, Row, State, useApp } from '../ui.tsx';

// The Invites page: the invites for new users, the form for a new invite, and
// the setup links of accounts. You can revoke items that are not used.

const openState = (item: { used_at: string | null; expires_at: string }, now: string) =>
  item.used_at ? 'used' : item.expires_at >= now ? 'open' : 'expired';

export function InvitesPage(props: { invites: AdminInviteInfo[]; setupLinks: AdminSetupLinkInfo[] }) {
  const { refresh, showError } = useApp();
  const [label, setLabel] = useState('');
  const [made, setMade] = useState<InviteResponse | null>(null);
  const now = new Date().toISOString();

  const create = async () => {
    try {
      const body: Body<typeof S.InviteBody> = label.trim() ? { label: label.trim() } : {};
      setMade(await api<InviteResponse>('POST', '/invites', body));
      setLabel('');
      await refresh();
    } catch (err) {
      showError(err);
    }
  };

  return (
    <>
      {made ? (
        <Group
          title="New invite"
          controls={
            <button type="button" onClick={() => setMade(null)}>
              Done
            </button>
          }
        >
          <div class="setting-items">
            <div class="setting-item">
              <div class="setting-item-info">
                <div class="setting-item-name">Invite code</div>
                <div class="setting-item-description">
                  This is the only time that the code shows. You can use it one time. It expires on{' '}
                  {when(made.expires_at)}. Its user creates the account in Obsidian, under <em>Log in</em>,{' '}
                  <em>I have an invite</em>.
                </div>
                <code>{made.token}</code>
              </div>
              <div class="setting-item-control">
                <button type="button" onClick={() => copy(made.token)}>
                  Copy
                </button>
              </div>
            </div>
          </div>
        </Group>
      ) : null}
      <Group
        title="Invites"
        controls={
          <>
            <input
              aria-label="Invite for"
              placeholder="The person for the invite (optional)"
              autocomplete="off"
              value={label}
              onInput={(e) => setLabel(e.currentTarget.value)}
            />
            <button type="button" class="mod-cta" onClick={create}>
              Create invite
            </button>
          </>
        }
      >
        <Items empty="There are no invites.">
          {props.invites.map((i) => (
            <Row
              key={i.id}
              name={i.label || `Invite ${i.id}`}
              desc={[
                `made ${when(i.created_at)} by ${i.created_by} · expires ${when(i.expires_at)}`,
                i.used_at ? `used by ${i.used_by ?? 'a deleted account'}, ${when(i.used_at)}` : null,
              ]}
            >
              <State of={openState(i, now)} />
              {openState(i, now) === 'open' ? (
                <Action label="Revoke" action={() => api('DELETE', `/invites/${i.id}`)} cls="danger" confirm />
              ) : null}
            </Row>
          ))}
        </Items>
      </Group>
      <Group
        title="Setup links"
        desc="You make them under Accounts, one for each device. A used link stays in the list."
      >
        <Items empty="There are no setup links.">
          {props.setupLinks.map((l) => (
            <Row
              key={l.id}
              name={l.vault ? `${l.username}, for the vault ${l.vault}` : l.username}
              desc={[
                `made ${when(l.created_at)}${l.created_by ? ` by ${l.created_by}` : ''} · expires ${when(l.expires_at)}`,
                l.used_at ? `used on ${l.used_device}, ${when(l.used_at)}` : null,
              ]}
            >
              <State of={openState(l, now)} />
              {openState(l, now) === 'open' ? (
                <Action
                  label="Revoke"
                  action={() => api('DELETE', `/admin/setup-links/${l.id}`)}
                  cls="danger"
                  confirm
                />
              ) : null}
            </Row>
          ))}
        </Items>
      </Group>
    </>
  );
}
