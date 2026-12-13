import type { AdminStatus } from '@vault-colab/shared';
import { ago, mib, size, when } from '../format.ts';
import { Group, Items, Row, State, useApp, Warning } from '../ui.tsx';

// The Status page: the service, its memory, its connections and its database snapshot.

export function StatusPage({ status: s }: { status: AdminStatus['service'] }) {
  const { refresh, showError } = useApp();
  const m = s.memory;
  const box = m.container;
  // As a part of the limit. If the kernel gave no value, the use is zero.
  const used = box.limit ? (box.current ?? 0) / box.limit : 0;
  const tight = box.limit && used > 0.85;
  const containerLine =
    box.limit != null
      ? `container ${mib(box.current)} of ${mib(box.limit)} (${Math.round(used * 100)} %)`
      : box.current != null
        ? `container ${mib(box.current)}, no limit`
        : 'no container limit found';
  const snap = s.snapshot;
  const late = snap?.at && Date.now() - Date.parse(snap.at) > 2 * snap.every_ms;
  const snapLine = snap?.at ? `${ago(snap.at)}, ${when(snap.at)}` : '';
  const c = s.connections;
  return (
    <Group
      title="Service"
      controls={
        <button type="button" onClick={() => refresh().catch(showError)}>
          Refresh
        </button>
      }
    >
      <Items empty="">
        <Row name={s.name} desc={[s.url, `schema ${s.schema_version} · Node ${s.node}`]} />
        <Row name="Running" desc={`since ${when(s.started_at)}`}>
          <State of={ago(s.started_at).replace(' ago', '')} />
        </Row>
        <Row
          name="Memory"
          desc={[
            `process ${mib(m.rss)} · heap ${mib(m.heap_used)} of ${mib(m.heap_total)}`,
            tight ? <Warning>{containerLine}</Warning> : containerLine,
          ]}
        >
          {box.limit ? <State of={`${Math.round(used * 100)} %`} /> : null}
        </Row>
        <Row
          name="Connections"
          desc={
            c
              ? `${c.live.documents} live notes open · ${c.live.sockets} live sockets · ${c.events.sockets} event sockets`
              : 'not available here'
          }
        />
        <Row
          name="Database snapshot"
          desc={
            snap ? (
              snap.at ? (
                [late ? <Warning>{snapLine}</Warning> : snapLine, size(snap.bytes)]
              ) : (
                <Warning>no snapshot</Warning>
              )
            ) : (
              'off'
            )
          }
        />
        <Row
          name="Automatic saves at night"
          desc={s.autosave_hour == null ? 'off' : `at ${s.autosave_hour}:00, in the time zone of the service`}
        />
      </Items>
    </Group>
  );
}
