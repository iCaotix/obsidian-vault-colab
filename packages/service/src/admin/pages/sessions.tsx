import type { AdminSessionInfo } from '@vault-colab/shared';
import { api } from '../api.ts';
import { ago, dots, when } from '../format.ts';
import { Action, Group, Items, Row } from '../ui.tsx';

// The Sessions page: all the logged-in devices, with a button to end each session.

export function SessionsPage({ sessions }: { sessions: AdminSessionInfo[] }) {
  return (
    <Group
      title="Sessions"
      desc="All logged-in devices, with the last plugin version that they sent. If you end a session, its device is logged out."
    >
      <Items empty="There are no sessions.">
        {sessions.map((s) => (
          <Row
            key={s.id}
            name={s.current ? `${s.device_name} (this page)` : s.device_name}
            desc={[
              dots(s.username, s.client_version && `plugin ${s.client_version}`),
              `last used ${ago(s.last_used_at)} · logged in ${when(s.created_at)}`,
            ]}
          >
            {s.current ? null : (
              <Action label="End" action={() => api('DELETE', `/admin/sessions/${s.id}`)} cls="danger" confirm />
            )}
          </Row>
        ))}
      </Items>
    </Group>
  );
}
