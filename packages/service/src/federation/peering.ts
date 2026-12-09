import type { FederationPeerAnswer, FederationPeerRequest, PeerInfo, PeerInviteInfo } from '@vault-colab/shared';
import { z } from 'zod';
import { originOnly } from '../config.ts';
import { type Db, inDays, now } from '../db.ts';
import { badRequest, conflict, HttpError, notFound } from '../errors.ts';
import { randomToken, tokenHash } from '../security.ts';
import { SERVER_NAME, type ServiceIdentity } from './identity.ts';
import { checkSignature, fetchAbout, fetchPeer, type PeerRow, type SignedRequest } from './sign.ts';

// Peering (design doc: Federation between services). One admin makes a peer
// invite; the other admin redeems it with the inviting service's URL. The
// redeeming service asks the inviting one who it is (`about`), then sends it
// its own name, URL and key with the code, signed with that key; the
// inviting one checks the code, asks `about` back at the URL it was given,
// and both keep a `peers` row. A name equal to the service's own or to an
// active peer's is refused on both sides, saying which.

export const PEER_INVITE_DAYS = 7;

/** What a federation endpoint needs of the service around it. */
export interface Federation {
  db: Db;
  identity: ServiceIdentity;
  /** This service's URL, as peers reach it. */
  url: string;
  /** After a change that may take access away: live and event connections are checked again. */
  accessChanged: () => void;
}

export const PeerRequestBody = z.object({
  code: z.string().min(1).max(200),
  name: z.string().regex(SERVER_NAME),
  url: z.string().min(1).max(2000),
  public_key: z.string().min(1).max(100),
});

/** A peer's URL: http or https, scheme, host and port only. */
export function peerUrl(raw: string): string {
  const url = originOnly(raw);
  if (!url) throw badRequest('a peer URL is http:// or https:// with a host, and no path');
  return url;
}

/** Why `name` cannot be a new peer's: it is this service's own, or an active peer's. */
function clash(f: Federation, name: string): HttpError | undefined {
  if (name.toLowerCase() === f.identity.name) {
    return conflict('name_clash', `the peer is named ${name}, like this service`, { name });
  }
  if (f.db.get("SELECT 1 AS x FROM peers WHERE name = ? COLLATE NOCASE AND state = 'active'", name)) {
    return conflict('name_clash', `this service already has a peer named ${name}`, { name });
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
    created_by: peer.created_by
      ? (db.get<{ username: string }>('SELECT username FROM users WHERE id = ?', peer.created_by)?.username ?? null)
      : null,
    created_at: peer.created_at,
    ended_at: peer.ended_at,
  };
}

/** A peer invite: its code exists only in this answer, and as a hash. */
export function createPeerInvite(f: Federation, adminId: number): PeerInviteInfo {
  const code = randomToken(24);
  const expires = inDays(PEER_INVITE_DAYS);
  const { id } = f.db.run(
    'INSERT INTO peer_invites (code_hash, created_by, created_at, expires_at) VALUES (?, ?, ?, ?)',
    tokenHash(code),
    adminId,
    now(),
    expires,
  );
  return { id, code, url: f.url, name: f.identity.name, expires_at: expires };
}

/** The redeeming side: `url` and `code` come from the other admin's invite. */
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
    // The inviting side's refusals, as the admin here should see them.
    if (err instanceof HttpError && err.code === 'peer_error') {
      const code = err.extra.peer_error;
      if (code === 'name_clash') throw conflict('name_clash', err.message, { name: f.identity.name });
      if (code === 'invalid_invite') throw new HttpError(403, 'invalid_invite', err.message);
    }
    throw err;
  }
  if (answer?.name !== about.name || answer.public_key !== about.public_key) {
    throw new HttpError(502, 'not_a_peer', `${url} answered as another service than its about said`);
  }
  const peer = f.db.tx(() => {
    const late = clash(f, about.name);
    if (late) throw late;
    const { id } = f.db.run(
      'INSERT INTO peers (name, url, public_key, created_by, created_at) VALUES (?, ?, ?, ?, ?)',
      about.name,
      url,
      about.public_key,
      adminId,
      now(),
    );
    return f.db.get<PeerRow>('SELECT * FROM peers WHERE id = ?', id)!;
  });
  return peerInfo(f.db, peer);
}

/**
 * The inviting side: POST /federation/v1/peer. Signed with the key in its
 * own body, which proves the sender holds it; the code proves an admin here
 * invited it.
 */
export async function acceptPeering(
  f: Federation,
  req: SignedRequest,
  body: FederationPeerRequest,
): Promise<FederationPeerAnswer> {
  const signedAs = checkSignature(body.public_key, req);
  if (signedAs.toLowerCase() !== body.name.toLowerCase()) {
    throw new HttpError(401, 'bad_signature', 'the request is signed under another name than it gives');
  }
  const hash = tokenHash(body.code);
  const invite = () =>
    f.db.get<{ id: number; created_by: number; expires_at: string; used_at: string | null }>(
      'SELECT * FROM peer_invites WHERE code_hash = ?',
      hash,
    );
  const valid = (i: ReturnType<typeof invite>) => i && i.used_at === null && i.expires_at >= now();
  if (!valid(invite())) throw new HttpError(403, 'invalid_invite', 'the peer invite is unknown, used or expired');
  const early = clash(f, body.name);
  if (early) throw early;
  const url = peerUrl(body.url);
  // That the service is where it says, under that name and key: requests go back there.
  const about = await fetchAbout(url);
  if (about.name !== body.name || about.public_key !== body.public_key) {
    throw new HttpError(400, 'bad_peer_url', `${url} answers as ${about.name}, with another key`);
  }
  f.db.tx(() => {
    const i = invite();
    if (!valid(i)) throw new HttpError(403, 'invalid_invite', 'the peer invite is unknown, used or expired');
    const late = clash(f, body.name);
    if (late) throw late;
    const { id } = f.db.run(
      'INSERT INTO peers (name, url, public_key, created_by, created_at) VALUES (?, ?, ?, ?, ?)',
      body.name,
      url,
      body.public_key,
      i!.created_by,
      now(),
    );
    f.db.run('UPDATE peer_invites SET used_at = ?, peer_id = ? WHERE id = ?', now(), id, i!.id);
  });
  return { name: f.identity.name, public_key: f.identity.publicKey };
}

/**
 * Ends a peering here: every share with the peer's users is revoked and their
 * sessions end, and every share offered by the peer to users here is revoked,
 * which ends the mounts made of it. The peer's users stay, disabled, as
 * authors in history. The caller tells the live and event servers.
 */
export function endPeering(db: Db, peerId: number): void {
  db.tx(() => {
    const at = now();
    db.run("UPDATE peers SET state = 'ended', ended_at = ? WHERE id = ? AND state = 'active'", at, peerId);
    const theirs = 'SELECT id FROM users WHERE peer_id = ?';
    db.run(
      `UPDATE shares SET state = 'revoked', revoked_at = ? WHERE state != 'revoked' AND recipient_id IN (${theirs})`,
      at,
      peerId,
    );
    db.run(`DELETE FROM sessions WHERE user_id IN (${theirs})`, peerId);
    db.run("UPDATE users SET state = 'disabled' WHERE peer_id = ?", peerId);
    db.run("UPDATE remote_offers SET state = 'revoked' WHERE peer_id = ? AND state != 'revoked'", peerId);
  });
}

/** The admin's end of a peering: tell the peer, then end it here whether or not the peer heard. */
export async function endPeeringWith(f: Federation, peerId: number): Promise<{ peer_told: boolean }> {
  const peer = f.db.get<PeerRow>('SELECT * FROM peers WHERE id = ?', peerId);
  if (!peer) throw notFound();
  if (peer.state !== 'active') return { peer_told: false };
  let told = true;
  try {
    await fetchPeer(f.identity, peer, 'DELETE', '/federation/v1/peer');
  } catch {
    told = false;
  }
  // The admin's request goes through the middleware that tells the live and event servers.
  endPeering(f.db, peer.id);
  return { peer_told: told };
}
