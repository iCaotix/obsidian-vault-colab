import type { AdminSessionInfo } from '@vault-colab/shared';
import { api } from '../api.ts';
import { ago, dots, when } from '../format.ts';
import { Action, Group, Items, Row } from '../ui.tsx';

// The Sessions page: every device logged in, and ending one.

export function SessionsPage({ sessions }: { sessions: AdminSessionInfo[] }) {
  return (
    <Group
      title="Sessions"
      desc="Each logged-in device, with the plugin version it last reported. Ending a session logs that device out."
    >
      <Items empty="No sessions.">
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
