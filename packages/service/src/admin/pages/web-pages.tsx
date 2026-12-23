import type { AdminSnapshotInfo } from '@vault-collab/shared';
import { api } from '../api.ts';
import { dots, size, when } from '../format.ts';
import { Action, Group, Items, Row } from '../ui.tsx';

export function WebPagesPage({ pages }: { pages: AdminSnapshotInfo[] }) {
  return (
    <Group
      title="Web pages"
      desc="Notes and folders that users share through a link. They are encrypted, and the service has no key. Thus this list has no titles."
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
  );
}
