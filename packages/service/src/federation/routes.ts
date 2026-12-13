import type { FederationAbout, FederationPing } from '@vault-colab/shared';
import { type Context, Hono } from 'hono';
import type { z } from 'zod';
import { badRequest, notFound } from '../errors.ts';
import type { PeerRow } from '../store/rows.ts';
import { localDirectory } from './directory.ts';
import { acceptPeering, endPeering, type Federation, PeerRequestBody } from './peering.ts';
import { redeemAssertion, remoteUserDisabled, SessionBody } from './sessions.ts';
import {
  acceptShare,
  changeOffer,
  leaveShare,
  OfferBody,
  OfferChangeBody,
  RecipientBody,
  receiveOffer,
} from './shares.ts';
import { requirePeer, signedRequest } from './sign.ts';

async function body<T extends z.ZodType>(c: Context, schema: T): Promise<z.infer<T>> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    throw badRequest('the body is not JSON');
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw badRequest(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
  return parsed.data;
}

function id(raw: string | undefined): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) throw notFound();
  return n;
}

/**
 * /federation/v1/: the requests of peers to this service (design doc:
 * Federation between services). These routes are before the session check,
 * because a peer has no session. It signs its requests.
 */
export function federationRoutes(f: Federation) {
  const { db, identity } = f;
  const fed = new Hono<{ Variables: { peer: PeerRow } }>();

  // --- without a signature, or signed with a key that is not stored -----------

  // The identity of this service, for a service that will peer with it.
  fed.get('/about', (c) =>
    c.json({ name: identity.name, public_key: identity.publicKey, version: 1 } satisfies FederationAbout),
  );

  // A different service uses a peer invite of this service.
  fed.post('/peer', async (c) => {
    const req = await signedRequest(c);
    return c.json(await acceptPeering(f, req, await body(c, PeerRequestBody)), 201);
  });

  // A session for a user of a peer, from an assertion that the service of the user signed.
  fed.post('/session', async (c) => c.json(redeemAssertion(f, await body(c, SessionBody)), 201));

  // --- signed by an active peer ----------------------------------------------

  fed.use('*', requirePeer(db, identity.name));

  // Shows that the peering operates in the two directions: each side has the name and the key of the other.
  fed.get('/ping', (c) => c.json({ name: identity.name, peer: c.get('peer').name } satisfies FederationPing));

  // The directory: all the active users here. Thus the users of the peer can share with them.
  fed.get('/users', (c) => c.json(localDirectory(db)));

  // The peer ended the peering.
  fed.delete('/peer', (c) => {
    endPeering(db, c.get('peer').id);
    f.accessChanged();
    return c.body(null, 204);
  });

  // A user of the peer was disabled there. Their sessions here end.
  fed.post('/users/:name/disabled', (c) => {
    remoteUserDisabled(f, c.get('peer'), c.req.param('name'));
    return c.body(null, 204);
  });

  // --- shares, at the service of the recipient ---------------------------------

  // A share from a user of the peer to a user here.
  fed.post('/offers', async (c) => c.json(receiveOffer(f, c.get('peer'), await body(c, OfferBody)), 201));

  // The owner changed the mode of the share, or ended it.
  fed.post('/offers/:share_id', async (c) => {
    changeOffer(f, c.get('peer'), id(c.req.param('share_id')), await body(c, OfferChangeBody));
    return c.body(null, 204);
  });

  // --- shares, at the service that owns them -------------------------------------

  // The recipient added the share to a vault at their home service. Mount it for them here.
  fed.post('/shares/:id/accept', async (c) => {
    const { recipient } = await body(c, RecipientBody);
    return c.json(acceptShare(f, c.get('peer'), id(c.req.param('id')), recipient));
  });

  // The recipient left the share.
  fed.post('/shares/:id/leave', async (c) => {
    const { recipient } = await body(c, RecipientBody);
    leaveShare(f, c.get('peer'), id(c.req.param('id')), recipient);
    return c.body(null, 204);
  });

  // All the other paths below /federation/v1/ belong to this service, never to a session.
  fed.all('*', () => {
    throw notFound();
  });

  return fed;
}
