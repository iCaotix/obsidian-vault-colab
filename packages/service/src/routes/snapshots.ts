import type { AdminSnapshots, SnapshotInfo, SnapshotPieceResponse } from '@vault-collab/shared';
import { Hono } from 'hono';
import { snapshotLimits } from '../config.ts';
import { notFound } from '../errors.ts';
import { body, type Deps, type Env, mib, query } from '../http/context.ts';
import * as S from '../http/schemas.ts';
import { receiveStream, STALL_MS } from '../http/transfers.ts';
import { Slots } from '../ratelimit.ts';
import { slot } from './mounts.ts';

// Web pages (docs/design/web-pages.md): the routes for their users and for the
// admin. The routes without a session are in pages.ts.

/** Concurrent uploads, for each user and for all users. A device sends one page at a time. */
const UPLOADS = [2, 8] as const;

const until = (days: number | null) => (days === null ? 'never deleted' : `deleted after ${days} day(s)`);

export function snapshotRoutes(deps: Deps) {
  const r = new Hono<Env>();
  const { config, snapshots, audit } = deps;
  const uploadSlots = new Slots<number>(...UPLOADS);

  r.post('/snapshots', async (c) => {
    const user = c.get('user');
    const b = await body(c, S.SnapshotBody);
    const created = snapshots.create(user.id, b.size_bytes, b.expires_days, b.share, snapshotLimits(config));
    audit.record(user.username, 'page.created', null, `${mib(b.size_bytes)}, ${until(b.expires_days)}`);
    return c.json(created satisfies SnapshotInfo, 201);
  });

  r.put('/snapshots/:id/share', async (c) => {
    snapshots.setShare(c.req.param('id'), c.get('user').id, await body(c, S.SnapshotShareBody));
    return c.body(null, 204);
  });

  // The pieces go to the id of the answer.
  r.post('/snapshots/:id/update', async (c) => {
    const user = c.get('user');
    const b = await body(c, S.SnapshotUpdateBody);
    const update = await snapshots.update(c.req.param('id'), user.id, b.size_bytes, snapshotLimits(config));
    audit.record(user.username, 'page.updated', null, mib(b.size_bytes));
    return c.json(update satisfies SnapshotInfo, 201);
  });

  r.post('/snapshots/:id/data', async (c) => {
    const user = c.get('user');
    const { offset } = query(c, S.SnapshotPiece);
    const raw = c.req.raw.body;
    const done = slot(uploadSlots, user.id);
    try {
      const received = await snapshots.receive(
        c.req.param('id'),
        user.id,
        offset,
        raw && receiveStream(raw, config.stallMs ?? STALL_MS),
      );
      return c.json({ received } satisfies SnapshotPieceResponse);
    } finally {
      done();
    }
  });

  r.delete('/snapshots/:id', async (c) => {
    const user = c.get('user');
    if (!(await snapshots.delete(c.req.param('id'), user.id))) throw notFound();
    audit.record(user.username, 'page.deleted', user.username);
    return c.body(null, 204);
  });

  // Only for an admin (app.ts). The list never contains the content.
  r.get('/admin/snapshots', (c) =>
    c.json({ pages: snapshots.all(), usage: snapshots.usage() } satisfies AdminSnapshots),
  );

  r.delete('/admin/snapshots/:id', async (c) => {
    const id = c.req.param('id');
    const owner = snapshots.all().find((s) => s.id === id)?.username ?? null;
    if (!(await snapshots.delete(id, null))) throw notFound();
    audit.record(c.get('user').username, 'page.deleted', owner);
    return c.body(null, 204);
  });

  return r;
}
