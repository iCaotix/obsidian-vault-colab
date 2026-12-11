// @ts-check

/** @import { FederationAbout, PeerInfo, PeerInviteInfo } from '@vault-colab/shared' */
import { api } from './api.js';
import { $, state, when } from './dom.js';
import { button, list, row, showError, warningLine } from './ui.js';
import { view } from './view.js';

// The Peers page (design doc: Federation between services): this service's
// name, the services it is peered with, inviting one and redeeming an invite.

/**
 * @param {PeerInfo[]} peers
 * @param {FederationAbout} about this service
 */
export function render(peers, about) {
  $('own-name').textContent = about.name;
  list(
    'peers',
    peers.map((p) =>
      row(
        p.name,
        [p.url, `since ${when(p.created_at)}`, p.plain_http ? warningLine('plain http: unencrypted') : null],
        state(p.state),
        p.state === 'active'
          ? button(
              'End',
              async () => {
                const { peer_told } = await api('DELETE', `/admin/peers/${p.id}`);
                if (!peer_told) view.afterRefresh = `${p.name} could not be told; the peering ended here only.`;
              },
              'danger',
              true,
            )
          : null,
      ),
    ),
    'No peers.',
  );
}

/** @param {() => Promise<void>} refresh */
export function wire(refresh) {
  $('new-peer-invite').addEventListener('click', async () => {
    try {
      /** @type {PeerInviteInfo} */
      const invite = await api('POST', '/admin/peers/invites');
      $('peer-invite-url').textContent = invite.url;
      $('peer-invite-code').textContent = invite.code;
      $('peer-invite-expires').textContent = when(invite.expires_at);
      $('peer-invite-plain').hidden = !invite.url.startsWith('http:');
      $('new-peer-invite-result').hidden = false;
    } catch (err) {
      showError(err);
    }
  });
  $('copy-peer-invite').addEventListener('click', () =>
    navigator.clipboard.writeText($('peer-invite-code').textContent ?? ''),
  );
  $('close-peer-invite').addEventListener('click', () => {
    $('new-peer-invite-result').hidden = true;
    $('peer-invite-code').textContent = '';
  });
  const redeem = $('redeem-peer', HTMLFormElement);
  redeem.addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = new FormData(redeem);
    try {
      await api('POST', '/admin/peers', { url: form.get('url'), code: form.get('code') });
      redeem.reset();
      await refresh();
    } catch (err) {
      showError(err);
    }
  });
}
