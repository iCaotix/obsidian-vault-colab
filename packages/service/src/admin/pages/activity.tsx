import type { AuditEntry } from '@vault-colab/shared';
import { useState } from 'preact/hooks';
import { api } from '../api.ts';
import { when } from '../format.ts';
import { Group, Items, Row, useApp } from '../ui.tsx';

// The Activity page: the audit log, with the newest entries first and 100 entries at a time.

/** The actions of the audit log, as the Activity page shows them. */
const ACTIONS: Record<string, string> = {
  login: 'logged in on',
  'login.failed': 'could not log in as',
  'login.setup_link': 'logged in with a setup link on',
  'login.reset': 'reset the login of',
  'session.ended': 'ended a session of',
  'account.registered': 'registered with an invite',
  'account.created': 'made the account',
  'account.changed': 'changed the account',
  'account.password_changed': 'changed the password of',
  'account.disabled': 'disabled',
  'account.enabled': 'enabled',
  'account.deleted': 'deleted the account',
  'invite.created': 'made an invite',
  'invite.revoked': 'revoked an invite',
  'setup_link.created': 'made a setup link for',
  'setup_link.revoked': 'revoked a setup link of',
  'vault.created': 'made the vault',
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
  'share.stopped': 'stopped the share',
  'share.left': 'left the share',
  'share.added': 'added the shared folder',
  'peer.invite_created': 'invited a service',
  'peer.added': 'peered with',
  'peer.ended': 'ended the peering with',
};

/** The number of audit log entries on one page. If a page is full, there can be more entries. */
const PAGE = 100;

export function ActivityPage({ audit }: { audit: AuditEntry[] }) {
  const { showError } = useApp();
  // The older entries that Show older loaded, below the newest page. A refresh
  // loads a new newest page and removes them.
  const [older, setOlder] = useState<{ below: AuditEntry[]; entries: AuditEntry[] }>({ below: audit, entries: [] });
  const entries = older.below === audit ? audit.concat(older.entries) : audit;
  const showOlder = async () => {
    const last = entries.at(-1);
    if (!last) return;
    try {
      const more = await api<AuditEntry[]>('GET', `/admin/audit?before=${last.id}`);
      setOlder({ below: audit, entries: entries.slice(audit.length).concat(more) });
    } catch (err) {
      showError(err);
    }
  };
  return (
    <>
      <Group
        title="Activity"
        desc="The actions of all users, for one year. This log never contains passwords, codes or note content."
      >
        <Items empty="There are no entries.">
          {entries.map((e) => (
            <Row
              key={e.id}
              name={[e.actor ?? 'Someone', ACTIONS[e.action] ?? e.action, e.target].filter(Boolean).join(' ')}
              desc={[e.detail, when(e.at)]}
            />
          ))}
        </Items>
      </Group>
      {entries.length > 0 && entries.length % PAGE === 0 ? (
        <div class="modal-button-container">
          <button type="button" onClick={showOlder}>
            Show older
          </button>
        </div>
      ) : null}
    </>
  );
}
