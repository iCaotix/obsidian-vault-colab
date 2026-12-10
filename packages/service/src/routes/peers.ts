import { Hono } from 'hono';
import { forbidden } from '../errors.ts';
import { createPeerInvite, endPeeringWith, peerInfo, redeemPeerInvite } from '../federation/peering.ts';
import { makeAssertion } from '../federation/sessions.ts';
import type { PeerRow } from '../federation/sign.ts';
import { body, type Deps, type Env, param } from '../http/context.ts';
import * as S from '../http/schemas.ts';

// Peers (design doc: Federation between services): the admin peers with
// other services, and users get the assertions and the directory they need
// to reach folders shared across them.

export function peerRoutes(deps: Deps) {
  const r = new Hono<Env>();
  const { db, audit, federation, directory } = deps;

  r.get('/admin/peers', (c) => {
    return c.json(db.all<PeerRow>("SELECT * FROM peers ORDER BY state = 'ended', name").map((p) => peerInfo(db, p)));
  });

  r.post('/admin/peers/invites', (c) => {
    const invite = createPeerInvite(federation, c.get('user').id);
    audit.record(c.get('user').username, 'peer.invite_created', null, `#${invite.id}`);
    return c.json(invite, 201);
  });

  r.post('/admin/peers', async (c) => {
    const b = await body(c, S.RedeemPeerBody);
    const peer = await redeemPeerInvite(federation, c.get('user').id, b.url, b.code);
    audit.record(c.get('user').username, 'peer.added', peer.name, peer.url);
    return c.json(peer, 201);
  });

  r.delete('/admin/peers/:id', async (c) => {
    const peer = db.get<PeerRow>('SELECT * FROM peers WHERE id = ?', param(c, 'id'));
    const ended = await endPeeringWith(federation, param(c, 'id'));
    if (peer?.state === 'active') {
      audit.record(
        c.get('user').username,
        'peer.ended',
        peer.name,
        ended.peer_told ? null : 'the peer could not be told',
      );
    }
    return c.json(ended);
  });

  /** An assertion for a peer: the plugin trades it there for a session of this user's (federation). */
  r.post('/peers/:id/assertion', (c) => {
    const user = c.get('user');
    if (user.peer_id !== null) throw forbidden('users of peers get assertions from their own service');
    return c.json(makeAssertion(federation, param(c, 'id'), user.username));
  });

  /** The users of every peer, for the share dialog. Not for a remote user: they share from home. */
  r.get('/peers/users', async (c) => {
    if (c.get('user').peer_id !== null) throw forbidden('users of peers share from their own service');
    return c.json(await directory.all());
  });

  return r;
}
