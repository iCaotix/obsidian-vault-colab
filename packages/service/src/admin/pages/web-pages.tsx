import type { AdminSnapshots, ServiceLimits } from '@vault-collab/shared';
import { api } from '../api.ts';
import { dots, mib, size, when } from '../format.ts';
import { Action, Group, Items, Row, State, Warning } from '../ui.tsx';

export function WebPagesPage({ pages, usage, limits }: AdminSnapshots & { limits: ServiceLimits }) {
  const quota = limits.snapshot_quota_bytes;
  return (
    <>
      <Group
        title="Limits"
        desc="VAULT_COLLAB_MAX_PAGE_MB and VAULT_COLLAB_PAGE_QUOTA_MB in the environment of the service set the limits."
      >
        <Items empty="">
          <Row
            name="One web page"
            desc={quota === 0 ? 'web pages are off' : `maximum ${mib(limits.max_snapshot_bytes)}`}
          />
          <Row
            name="All the web pages of one user"
            desc={quota === 0 ? 'web pages are off' : `maximum ${mib(quota)}`}
          />
        </Items>
      </Group>
      <Group title="Use" desc="The web pages of each user together, also the uploads that are not complete.">
        <Items empty="No user has a web page.">
          {usage.map(({ username, bytes }) => {
            const used = quota === 0 ? size(bytes) : `${size(bytes)} of ${mib(quota)}`;
            return (
              <Row key={username} name={username} desc={bytes > quota ? <Warning>{used}</Warning> : used}>
                {quota === 0 ? null : <State of={`${Math.round((bytes / quota) * 100)} %`} />}
              </Row>
            );
          })}
        </Items>
      </Group>
      <Group
        title="Web pages"
        desc="Notes and folders that users share through a link. The files are encrypted. This list does not show the titles, because they can tell what the notes contain."
      >
        <Items empty="There are no web pages.">
          {pages.map((p) => (
            <Row
              key={p.id}
              name={p.username}
              desc={[
                dots(size(p.size_bytes), `made ${when(p.created_at)}`, p.updated_at && `updated ${when(p.updated_at)}`),
                p.expires_at ? `deleted on ${when(p.expires_at)}` : 'never deleted',
              ]}
            >
              <Action label="Delete" action={() => api('DELETE', `/admin/snapshots/${p.id}`)} cls="danger" confirm />
            </Row>
          ))}
        </Items>
      </Group>
    </>
  );
}
