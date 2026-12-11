// @ts-check

/** @import { AdminInviteInfo, AdminSetupLinkInfo, InviteResponse } from '@vault-colab/shared' */
import { api } from './api.js';
import { $, state, when } from './dom.js';
import { button, list, row, showError } from './ui.js';

// The Invites page: invites for registering, making one, and the setup
// links made for accounts, revoked while unused.

/**
 * @param {AdminInviteInfo[]} invites
 * @param {AdminSetupLinkInfo[]} setupLinks
 * @param {string} now
 */
export function render(invites, setupLinks, now) {
  list(
    'invites',
    invites.map((i) => {
      const open = !i.used_at && i.expires_at >= now;
      return row(
        i.label || `Invite ${i.id}`,
        [
          `created ${when(i.created_at)} by ${i.created_by} · expires ${when(i.expires_at)}`,
          i.used_at ? `used by ${i.used_by ?? 'a deleted account'}, ${when(i.used_at)}` : null,
        ],
        i.used_at ? state('used') : state(open ? 'open' : 'expired'),
        open ? button('Revoke', () => api('DELETE', `/invites/${i.id}`), 'danger', true) : null,
      );
    }),
    'No invites yet.',
  );

  list(
    'setup-links',
    setupLinks.map((l) => {
      const open = !l.used_at && l.expires_at >= now;
      return row(
        l.vault ? `${l.username}, for the vault ${l.vault}` : l.username,
        [
          `made ${when(l.created_at)}${l.created_by ? ` by ${l.created_by}` : ''} · expires ${when(l.expires_at)}`,
          l.used_at ? `used on ${l.used_device}, ${when(l.used_at)}` : null,
        ],
        l.used_at ? state('used') : state(open ? 'open' : 'expired'),
        open ? button('Revoke', () => api('DELETE', `/admin/setup-links/${l.id}`), 'danger', true) : null,
      );
    }),
    'No setup links yet.',
  );
}

/** @param {() => Promise<void>} refresh */
export function wire(refresh) {
  $('new-invite').addEventListener('click', async () => {
    try {
      const label = $('invite-label', HTMLInputElement).value.trim();
      /** @type {InviteResponse} */
      const invite = await api('POST', '/invites', label ? { label } : {});
      $('invite-label', HTMLInputElement).value = '';
      $('invite-token').textContent = invite.token;
      $('invite-expires').textContent = when(invite.expires_at);
      $('new-invite-result').hidden = false;
      await refresh();
    } catch (err) {
      showError(err);
    }
  });
  $('copy-invite').addEventListener('click', () => navigator.clipboard.writeText($('invite-token').textContent ?? ''));
  $('close-invite').addEventListener('click', () => {
    $('new-invite-result').hidden = true;
    $('invite-token').textContent = '';
  });
}
