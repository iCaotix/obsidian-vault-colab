import type { AdminShareInfo } from '@vault-colab/shared';
import { when } from '../format.ts';
import { Group, Items, Row, State } from '../ui.tsx';

// The Shares page: all the shared folders, with their owners and recipients.

export function SharesPage({ shares }: { shares: AdminShareInfo[] }) {
  return (
    <Group title="Shares" desc="Folders that users share with each other. Their owners manage them in Obsidian.">
      <Items empty="There are no shared folders.">
        {shares.map((s) => (
          <Row
            key={s.id}
            name={s.path}
            desc={[
              s.repo,
              `${s.shared_by} → ${s.recipient} · ${s.mode === 'rw' ? 'can edit' : 'read only'} · since ${when(s.created_at)}`,
            ]}
          >
            <State of={s.state} />
          </Row>
        ))}
      </Items>
    </Group>
  );
}
