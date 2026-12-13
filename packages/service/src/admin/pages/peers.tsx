import type { FederationAbout, PeerInfo, PeerInviteInfo } from '@vault-colab/shared';
import { useState } from 'preact/hooks';
import type * as S from '../../http/schemas.ts';
import { api, type Body } from '../api.ts';
import { when } from '../format.ts';
import { Action, copy, Field, FormGroup, Group, Items, Row, State, useApp, Warning } from '../ui.tsx';

// The Peers page (design doc: Federation between services): the name of this
// service, its peers, the form to invite a service, and the form to use an
// invite.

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
          title="Invitation for a different service"
          controls={
            <button type="button" onClick={() => setInvite(null)}>
              Done
            </button>
          }
        >
          <div class="setting-items">
            <div class="setting-item">
              <div class="setting-item-info">
                <div class="setting-item-name">Give this URL and this code to the admin of the other service</div>
                <div class="setting-item-description">
                  This is the only time that the code shows. You can use it one time. It expires on{' '}
                  {when(invite.expires_at)}.
                </div>
                <code>{invite.url}</code>
                <code>{invite.code}</code>
                {invite.url.startsWith('http:') ? (
                  <Warning>
                    WARNING: Use this only on a network that you trust. The URL of this service is plain http://. Notes
                    and session tokens between the two services go through the network without encryption.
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
            Other Vault Colab services. Their users and the users of this service can share folders with each other.
            This service is <strong>{about.name}</strong>.
          </>
        }
      >
        <Items empty="There are no peers.">
          {peers.map((p) => (
            <Row
              key={p.id}
              name={p.name}
              desc={[
                p.url,
                `since ${when(p.created_at)}`,
                p.plain_http ? <Warning>plain http: no encryption</Warning> : null,
              ]}
            >
              <State of={p.state} />
              {p.state === 'active' ? (
                <Action
                  label="End"
                  action={async () => {
                    const { peer_told } = await api<{ peer_told: boolean }>('DELETE', `/admin/peers/${p.id}`);
                    if (!peer_told) notify(`Could not tell ${p.name}. The peering ended only here.`);
                  }}
                  cls="danger"
                  confirm
                />
              ) : null}
            </Row>
          ))}
        </Items>
      </Group>
      <FormGroup title="Join a different service" submit="Peer" onSubmit={redeem}>
        <Field
          name="url"
          label="URL of the other service"
          desc="From the invitation of its admin."
          type="url"
          placeholder="https://notes.example.org"
          required
        />
        <Field name="code" label="Code" required />
      </FormGroup>
    </>
  );
}
