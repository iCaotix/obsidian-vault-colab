import type { FederationAbout, FederationPing } from '@vault-colab/shared';
import { Hono } from 'hono';
import type { Db } from '../db.ts';
import { notFound } from '../errors.ts';
import type { ServiceIdentity } from './identity.ts';
import { type PeerRow, requirePeer } from './sign.ts';

/**
 * /federation/v1/: what peers ask of this service (design doc: Federation
 * between services). Mounted before the session check: a peer has no
 * session, it signs its requests instead.
 */
export function federationRoutes(db: Db, identity: ServiceIdentity) {
  const fed = new Hono<{ Variables: { peer: PeerRow } }>();

  // --- unsigned ----------------------------------------------------------------

  // Who this service is, for a service about to peer with it.
  fed.get('/about', (c) =>
    c.json({ name: identity.name, public_key: identity.publicKey, version: 1 } satisfies FederationAbout),
  );

  // --- signed by an active peer ------------------------------------------------

  fed.use('*', requirePeer(db));

  // That the peering works both ways: each side knows the other's name and key.
  fed.get('/ping', (c) => c.json({ name: identity.name, peer: c.get('peer').name } satisfies FederationPing));

  // Anything else under /federation/v1/ is this service's, never a session's.
  fed.all('*', () => {
    throw notFound();
  });

  return fed;
}
