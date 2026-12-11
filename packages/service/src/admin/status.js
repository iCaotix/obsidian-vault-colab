// @ts-check

/** @import { AdminStatus } from '@vault-colab/shared' */
import { ago, mib, size, state, when } from './dom.js';
import { list, row, warningLine } from './ui.js';

// The Status page: the service, its memory, connections and database snapshot.

/** @param {AdminStatus['service']} s */
export function render(s) {
  const m = s.memory;
  const box = m.container;
  // As a share of the limit; a use the kernel did not report counts as none.
  const used = box.limit ? (box.current ?? 0) / box.limit : 0;
  const tight = box.limit && used > 0.85;
  const containerLine =
    box.limit != null
      ? `container ${mib(box.current)} of ${mib(box.limit)} (${Math.round(used * 100)} %)`
      : box.current != null
        ? `container ${mib(box.current)}, no limit`
        : 'no container limit seen';
  const snap = s.snapshot;
  const late = snap?.at && Date.now() - Date.parse(snap.at) > 2 * snap.every_ms;
  const c = s.connections;
  list(
    'status',
    [
      row(s.name, [s.url, `schema ${s.schema_version} · Node ${s.node}`]),
      row('Running', `since ${when(s.started_at)}`, state(ago(s.started_at).replace(' ago', ''))),
      row(
        'Memory',
        [
          `process ${mib(m.rss)} · heap ${mib(m.heap_used)} of ${mib(m.heap_total)}`,
          tight ? warningLine(containerLine) : containerLine,
        ],
        box.limit ? state(`${Math.round(used * 100)} %`) : null,
      ),
      row(
        'Connections',
        c
          ? `${c.live.documents} live notes open · ${c.live.sockets} live sockets · ${c.events.sockets} event sockets`
          : 'not counted here',
      ),
      row(
        'Database snapshot',
        snap
          ? snap.at
            ? [
                late ? warningLine(`${ago(snap.at)}, ${when(snap.at)}`) : `${ago(snap.at)}, ${when(snap.at)}`,
                size(snap.bytes),
              ]
            : warningLine('none yet')
          : 'off',
      ),
      row('Saves at night', s.autosave_hour == null ? 'off' : `at ${s.autosave_hour}:00, service time`),
    ],
    '',
  );
}
