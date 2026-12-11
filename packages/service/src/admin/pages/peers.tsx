import type { FederationAbout, PeerInfo, PeerInviteInfo } from '@vault-colab/shared';
import { useState } from 'preact/hooks';
import type * as S from '../../http/schemas.ts';
import { api, type Body } from '../api.ts';
import { when } from '../format.ts';
import { Action, copy, Field, FormGroup, Group, Items, Row, State, useApp, Warning } from '../ui.tsx';

// The Peers page (design doc: Federation between services): this service's
// name, the services it is peered with, inviting one and redeeming an invite.

export function PeersPage({ peers, about }: { peers: PeerInfo[]; about: FederationAbout }) {
  const { refresh, notify, showError } = useApp();
  const [invite, setInvite] = useState<PeerInviteInfo | null>(null);

  const makeInvite = async () => {
    try {
      setInvite(await api<PeerInviteInfo>('POST', '/admin/peers/invites'));
    } catch (err) {
      showError(err);
    }
  };
  const redeem = async (form: FormData, node: HTMLFormElement) => {
    const body: Body<typeof S.RedeemPeerBody> = { url: String(form.get('url')), code: String(form.get('code')) };
    try {
      await api('POST', '/admin/peers', body);
      node.reset();
      await refresh();
    } catch (err) {
      showError(err);
    }
  };

  return (
    <>
      {invite ? (
        <Group
          title="Invitation for another service"
          controls={
            <button type="button" onClick={() => setInvite(null)}>
              Done
            </button>
          }
        >
          <div class="setting-items">
            <div class="setting-item">
              <div class="setting-item-info">
                <div class="setting-item-name">Give the other service's admin this URL and code</div>
                <div class="setting-item-description">
                  The code is shown only now, works once, and expires on {when(invite.expires_at)}.
                </div>
                <code>{invite.url}</code>
                <code>{invite.code}</code>
                {invite.url.startsWith('http:') ? (
                  <Warning>
                    This service's URL is plain http://: notes and session tokens between the two services cross the
                    network unencrypted. Use it only on a network you trust.
                  </Warning>
                ) : null}
              </div>
              <div class="setting-item-control">
                <button type="button" onClick={() => copy(invite.code)}>
                  Copy code
                </button>
              </div>
            </div>
          </div>
        </Group>
      ) : null}
      <Group
        title="Peers"
        controls={
          <button type="button" class="mod-cta" onClick={makeInvite}>
            Invite a service
          </button>
        }
        desc={
          <>
            Other Vault Colab services whose users can share folders with this one's. This service is{' '}
            <strong>{about.name}</strong>.
          </>
        }
      >
        <Items empty="No peers.">
          {peers.map((p) => (
            <Row
              key={p.id}
              name={p.name}
              desc={[
                p.url,
                `since ${when(p.created_at)}`,
                p.plain_http ? <Warning>plain http: unencrypted</Warning> : null,
              ]}
            >
              <State of={p.state} />
              {p.state === 'active' ? (
                <Action
                  label="End"
                  action={async () => {
                    const { peer_told } = await api<{ peer_told: boolean }>('DELETE', `/admin/peers/${p.id}`);
                    if (!peer_told) notify(`${p.name} could not be told; the peering ended here only.`);
                  }}
                  cls="danger"
                  confirm
                />
              ) : null}
            </Row>
          ))}
        </Items>
      </Group>
      <FormGroup title="Join another service" submit="Peer" onSubmit={redeem}>
        <Field
          name="url"
          label="Other service's URL"
          desc="From its admin's invitation."
          type="url"
          placeholder="https://notes.example.org"
          required
        />
        <Field name="code" label="Code" required />
      </FormGroup>
    </>
  );
}
