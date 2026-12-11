// @ts-check

/** @import { AuditEntry } from '@vault-colab/shared' */
import { api } from './api.js';
import { $, when } from './dom.js';
import { list, row, showError } from './ui.js';

// The Activity page: the audit log, newest first, 100 entries at a time.

/** The audit log's actions, as the Activity page says them. */
/** @type {Record<string, string>} */
const ACTIONS = {
  login: 'logged in on',
  'login.failed': 'failed to log in as',
  'login.setup_link': 'logged in with a setup link on',
  'login.reset': 'reset the login of',
  'session.ended': 'ended a session of',
  'account.registered': 'registered with an invite',
  'account.created': 'created the account',
  'account.changed': 'changed the account',
  'account.password_changed': 'changed the password of',
  'account.disabled': 'disabled',
  'account.enabled': 'enabled',
  'account.deleted': 'deleted the account',
  'invite.created': 'created an invite',
  'invite.revoked': 'revoked an invite',
  'setup_link.created': 'made a setup link for',
  'setup_link.revoked': 'revoked a setup link of',
  'vault.created': 'created the vault',
  'vault.renamed': 'renamed a vault to',
  'vault.deleted': 'deleted the vault',
  'vault.repo_set': 'set the repo of the vault',
  'repo.connected': 'connected',
  'repo.verified': 'verified',
  'repo.changed': 'changed',
  'repo.disconnected': 'disconnected',
  'repo.owner_added': 'added an owner to',
  'repo.owner_removed': 'removed an owner from',
  'share.offered': 'shared',
  'share.changed': 'changed the share',
  'share.stopped': 'stopped sharing',
  'share.left': 'left the share',
  'share.added': 'added the shared folder',
  'peer.invite_created': 'invited a service',
  'peer.added': 'peered with',
  'peer.ended': 'ended the peering with',
};

/** Entries shown so far, newest first; Show older adds to them. */
/** @type {AuditEntry[]} */
let entries = [];

/** @param {AuditEntry[]} audit */
export function render(audit) {
  entries = audit;
  draw();
}

function draw() {
  list(
    'audit',
    entries.map((e) =>
      row([e.actor ?? 'Someone', ACTIONS[e.action] ?? e.action, e.target].filter(Boolean).join(' '), [
        e.detail,
        when(e.at),
      ]),
    ),
    'Nothing yet.',
  );
  // A full page means there may be more.
  $('older-audit').hidden = entries.length === 0 || entries.length % 100 !== 0;
}

export function wire() {
  $('older-audit').addEventListener('click', async () => {
    const last = entries.at(-1);
    if (!last) return;
    try {
      entries = entries.concat(await api('GET', `/admin/audit?before=${last.id}`));
      draw();
    } catch (err) {
      showError(err);
    }
  });
}
