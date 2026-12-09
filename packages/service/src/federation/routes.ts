import type { FederationAbout, FederationPing } from '@vault-colab/shared';
import { Hono } from 'hono';
import { badRequest, notFound } from '../errors.ts';
import { localDirectory } from './directory.ts';
import { acceptPeering, endPeering, type Federation, PeerRequestBody } from './peering.ts';
import { type PeerRow, requirePeer, signedRequest } from './sign.ts';

/**
 * /federation/v1/: what peers ask of this service (design doc: Federation
 * between services). Mounted before the session check: a peer has no
 * session, it signs its requests instead.
 */
export function federationRoutes(f: Federation) {
  const { db, identity } = f;
  const fed = new Hono<{ Variables: { peer: PeerRow } }>();

  // --- unsigned, or signed with a key not yet stored -------------------------

  // Who this service is, for a service about to peer with it.
  fed.get('/about', (c) =>
    c.json({ name: identity.name, public_key: identity.publicKey, version: 1 } satisfies FederationAbout),
  );

  // A service redeeming one of this service's peer invites.
  fed.post('/peer', async (c) => {
    const req = await signedRequest(c);
    let raw: unknown;
    try {
      raw = await c.req.json();
    } catch {
      throw badRequest('body is not JSON');
    }
    const parsed = PeerRequestBody.safeParse(raw);
    if (!parsed.success)
      throw badRequest(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
    return c.json(await acceptPeering(f, req, parsed.data), 201);
  });

  // --- signed by an active peer ----------------------------------------------

  fed.use('*', requirePeer(db));

  // That the peering works both ways: each side knows the other's name and key.
  fed.get('/ping', (c) => c.json({ name: identity.name, peer: c.get('peer').name } satisfies FederationPing));

  // The directory: every active user here, so the peer's users can share with them.
  fed.get('/users', (c) => c.json(localDirectory(db)));

  // The peer ended the peering.
  fed.delete('/peer', (c) => {
    endPeering(db, c.get('peer').id);
    f.accessChanged();
    return c.body(null, 204);
  });

  // Anything else under /federation/v1/ is this service's, never a session's.
  fed.all('*', () => {
    throw notFound();
  });

  return fed;
}
