import type { FederationPeerAnswer, FederationPeerRequest, PeerInfo, PeerInviteInfo } from '@vault-colab/shared';
import { z } from 'zod';
import { originOnly } from '../config.ts';
import { type Db, inDays, now } from '../db.ts';
import { badRequest, conflict, HttpError, notFound } from '../errors.ts';
import { randomToken, tokenHash } from '../security.ts';
import { revokeOffersOfPeer } from '../store/offers.ts';
import {
  activePeerByName,
  endPeer,
  insertPeer,
  insertPeerInvite,
  markPeerInviteUsed,
  peerById,
  peerInviteByHash,
} from '../store/peers.ts';
import type { PeerRow } from '../store/rows.ts';
import { deletePeerUsersSessions } from '../store/sessions.ts';
import { revokeSharesToPeer } from '../store/shares.ts';
import { disablePeerUsers, userById } from '../store/users.ts';
import { SERVER_NAME, type ServiceIdentity } from './identity.ts';
import { checkSignature, fetchAbout, fetchPeer, type SignedRequest } from './sign.ts';

// Peering (design doc: Federation between services). This is the procedure
// between service A, where the admin makes the invite, and service B:
//
// 1. The admin of A makes a peer invite. The admin of B enters it, with the URL
//    of A.
// 2. B asks A for its identity (`about`).
// 3. B sends its name, URL and key, together with the code, to A. The key signs
//    this request.
// 4. A examines the code and asks B for `about` at the given URL.
// 5. The two services each keep a `peers` row.
//
// The two sides reject a name that is the name of the service or of an active
// peer, and tell which.

export const PEER_INVITE_DAYS = 7;

/** The parts of the service that a federation endpoint uses. */
export interface Federation {
  db: Db;
  identity: ServiceIdentity;
  /** The URL of this service for its peers. */
  url: string;
  /**
   * Runs after a change that can remove access. The service then examines the
   * live connections and the event connections again.
   */
  accessChanged: () => void;
}

export const PeerRequestBody = z.object({
  code: z.string().min(1).max(200),
  name: z.string().regex(SERVER_NAME),
  url: z.string().min(1).max(2000),
  public_key: z.string().min(1).max(100),
}) satisfies z.ZodType<FederationPeerRequest>;

/** The URL of a peer: http or https, with only a scheme, a host and a port. */
export function peerUrl(raw: string): string {
  const url = originOnly(raw);
  if (!url) throw badRequest('the URL of a peer must be http:// or https:// with a host and without a path');
  return url;
}

/** The reason why `name` cannot be the name of a new peer: this service or an active peer has it. */
function clash(f: Federation, name: string): HttpError | undefined {
  if (name.toLowerCase() === f.identity.name) {
    return conflict('name_clash', `the name of the peer is ${name}, the same as this service`, { name });
  }
  if (activePeerByName(f.db, name)) {
    return conflict('name_clash', `this service already has a peer with the name ${name}`, { name });
  }
  return undefined;
}

export function peerInfo(db: Db, peer: PeerRow): PeerInfo {
  return {
    id: peer.id,
    name: peer.name,
    url: peer.url,
    state: peer.state,
    plain_http: peer.url.startsWith('http:'),
    created_by: peer.created_by ? (userById(db, peer.created_by)?.username ?? null) : null,
    created_at: peer.created_at,
    ended_at: peer.ended_at,
  };
}

/** Makes a peer invite. Its code is only in this answer, and the database contains its hash. */
export function createPeerInvite(f: Federation, adminId: number): PeerInviteInfo {
  const code = randomToken(24);
  const expires = inDays(PEER_INVITE_DAYS);
  const id = insertPeerInvite(f.db, tokenHash(code), adminId, expires);
  return { id, code, url: f.url, name: f.identity.name, expires_at: expires };
}

/** The side that uses the invite (B). `url` and `code` come from the invite of the other admin. */
export async function redeemPeerInvite(
  f: Federation,
  adminId: number,
  rawUrl: string,
  code: string,
): Promise<PeerInfo> {
  const url = peerUrl(rawUrl);
  const about = await fetchAbout(url);
  const early = clash(f, about.name);
  if (early) throw early;
  const request: FederationPeerRequest = { code, name: f.identity.name, url: f.url, public_key: f.identity.publicKey };
  let answer: FederationPeerAnswer;
  try {
    answer = await fetchPeer<FederationPeerAnswer>(
      f.identity,
      { name: about.name, url },
      'POST',
      '/federation/v1/peer',
      request,
    );
  } catch (err) {
    // The errors of the other side, in the form for the admin here.
    if (err instanceof HttpError && err.code === 'peer_error') {
      const code = err.extra.peer_error;
      if (code === 'name_clash') throw conflict('name_clash', err.message, { name: f.identity.name });
      if (code === 'invalid_invite') throw new HttpError(403, 'invalid_invite', err.message);
    }
    throw err;
  }
  if (answer?.name !== about.name || answer.public_key !== about.public_key) {
    throw new HttpError(502, 'not_a_peer', `${url} answered as a different service than in its about`);
  }
  const peer = f.db.tx(() => {
    const late = clash(f, about.name);
    if (late) throw late;
    const id = insertPeer(f.db, { name: about.name, url, publicKey: about.public_key, createdBy: adminId });
    return peerById(f.db, id)!;
  });
  return peerInfo(f.db, peer);
}

/**
 * The side that made the invite (A): POST /federation/v1/peer. The key in the
 * body signs the request, which proves that the sender has the key. The code
 * proves that an admin here made the invite.
 */
export async function acceptPeering(
  f: Federation,
  req: SignedRequest,
  body: FederationPeerRequest,
): Promise<FederationPeerAnswer> {
  const signedAs = checkSignature(f.identity.name, body.public_key, req);
  if (signedAs.toLowerCase() !== body.name.toLowerCase()) {
    throw new HttpError(401, 'bad_signature', 'the name in the signature is different from the name in the request');
  }
  const hash = tokenHash(body.code);
  const invite = () => peerInviteByHash(f.db, hash);
  const valid = (i: ReturnType<typeof invite>) => i && i.used_at === null && i.expires_at >= now();
  if (!valid(invite())) throw new HttpError(403, 'invalid_invite', 'the peer invite is not known, used or expired');
  const early = clash(f, body.name);
  if (early) throw early;
  const url = peerUrl(body.url);
  // Make sure that the service is at its given address, with the same name and
  // key. The requests of this service go there.
  const about = await fetchAbout(url);
  if (about.name !== body.name || about.public_key !== body.public_key) {
    throw new HttpError(400, 'bad_peer_url', `${url} answers as ${about.name}, with a different key`);
  }
  f.db.tx(() => {
    const i = invite();
    if (!valid(i)) throw new HttpError(403, 'invalid_invite', 'the peer invite is not known, used or expired');
    const late = clash(f, body.name);
    if (late) throw late;
    const id = insertPeer(f.db, { name: body.name, url, publicKey: body.public_key, createdBy: i!.created_by });
    markPeerInviteUsed(f.db, i!.id, id);
  });
  return { name: f.identity.name, public_key: f.identity.publicKey };
}

/**
 * Ends a peering on this service. All the shares with the users of the peer are
 * revoked, and their sessions end. All the shares that the peer offered to
 * users here are revoked, and their mounts end. The users of the peer stay as
 * disabled users, because they are authors in the history. The caller tells the
 * live server and the event server.
 */
export function endPeering(db: Db, peerId: number): void {
  db.tx(() => {
    endPeer(db, peerId);
    revokeSharesToPeer(db, peerId);
    deletePeerUsersSessions(db, peerId);
    disablePeerUsers(db, peerId);
    revokeOffersOfPeer(db, peerId);
  });
}

/** The admin ends a peering. Tell the peer, then end the peering here, also if the peer did not answer. */
export async function endPeeringWith(f: Federation, peerId: number): Promise<{ peer_told: boolean }> {
  const peer = peerById(f.db, peerId);
  if (!peer) throw notFound();
  if (peer.state !== 'active') return { peer_told: false };
  let told = true;
  try {
    await fetchPeer(f.identity, peer, 'DELETE', '/federation/v1/peer');
  } catch {
    told = false;
  }
  // The request of the admin goes through the middleware that tells the live server and the event server.
  endPeering(f.db, peer.id);
  return { peer_told: told };
}
