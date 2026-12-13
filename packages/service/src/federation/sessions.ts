import { randomUUID } from 'node:crypto';
import type { FederationSession, PeerAssertion } from '@vault-colab/shared';
import { z } from 'zod';
import { HttpError, notFound } from '../errors.ts';
import { createSession } from '../session.ts';
import { useAssertion } from '../store/federation.ts';
import { activePeerById, activePeerByName, activePeers } from '../store/peers.ts';
import type { PeerRow } from '../store/rows.ts';
import { deleteSessionsOf } from '../store/sessions.ts';
import { vaultNamed } from '../store/vaults.ts';
import { signBytes, verifyBytes } from './identity.ts';
import type { Federation } from './peering.ts';
import { HIDDEN_VAULT } from './shares.ts';
import { fetchPeer, peerUser } from './sign.ts';

// Sessions for remote users (design doc: Federation between services). Jenny
// logs in only at her own service. If a peer shares folders with her, her
// plugin asks her service for an assertion. This is a token that is valid for
// one minute, signed by her service, for her and that peer. The peer examines
// it and returns a session of its remote user jenny@jennys-server. That session
// has access only to the folders that are shared with her there. Each assertion
// is valid for one use.

/** The time that an assertion is valid after it was made. */
const ASSERTION_SECONDS = 60;
/** The maximum difference between the clocks of the two services for an assertion. */
const ASSERTION_SKEW_SECONDS = 60;

interface AssertionClaims {
  /** The name of the home service. */
  iss: string;
  /** The service for which the session is. */
  aud: string;
  /** The username at the home service. */
  sub: string;
  iat: number;
  exp: number;
  jti: string;
}

export const SessionBody = z.object({
  assertion: z.string().min(1).max(2000),
  device_name: z.string().min(1).max(200),
});

/** At the home service: makes an assertion for a local user, for one active peer. */
export function makeAssertion(f: Federation, peerId: number, username: string): PeerAssertion {
  const peer = activePeerById(f.db, peerId);
  if (!peer) throw notFound();
  const iat = Math.floor(Date.now() / 1000);
  const claims: AssertionClaims = {
    iss: f.identity.name,
    aud: peer.name,
    sub: username,
    iat,
    exp: iat + ASSERTION_SECONDS,
    jti: randomUUID(),
  };
  const payload = new TextEncoder().encode(JSON.stringify(claims));
  return {
    assertion: `${Buffer.from(payload).toString('base64url')}.${signBytes(f.identity, payload)}`,
    expires_at: new Date(claims.exp * 1000).toISOString(),
  };
}

const refused = (message: string) => new HttpError(401, 'bad_assertion', message);

/**
 * At the service that owns the share: POST /federation/v1/session. Examines the
 * assertion: its signature against the stored key of its issuer, its audience
 * and its time. The assertion must not be used before. Then returns a session
 * of the remote user of that peer.
 */
export function redeemAssertion(
  f: Federation,
  body: z.infer<typeof SessionBody>,
  nowSeconds = Math.floor(Date.now() / 1000),
): FederationSession {
  const [encoded, signature, extra] = body.assertion.split('.');
  if (!encoded || !signature || extra !== undefined) throw refused('the form of the assertion is incorrect');
  const payload = Buffer.from(encoded, 'base64url');
  let claims: Partial<AssertionClaims> | null;
  try {
    claims = JSON.parse(payload.toString('utf8')) as Partial<AssertionClaims> | null;
  } catch {
    throw refused('the form of the assertion is incorrect');
  }
  if (
    claims === null ||
    typeof claims.iss !== 'string' ||
    typeof claims.aud !== 'string' ||
    typeof claims.sub !== 'string' ||
    typeof claims.iat !== 'number' ||
    typeof claims.exp !== 'number' ||
    typeof claims.jti !== 'string' ||
    claims.jti.length > 100
  ) {
    throw refused('the form of the assertion is incorrect');
  }
  const peer = activePeerByName(f.db, claims.iss);
  if (!peer) throw refused(`no active peering with ${claims.iss}`);
  if (!verifyBytes(peer.public_key, payload, signature))
    throw refused(`the signature of the assertion is not from ${peer.name}`);
  if (claims.aud !== f.identity.name) throw refused(`the assertion is for ${claims.aud}, not this service`);
  if (nowSeconds > claims.exp + ASSERTION_SKEW_SECONDS || claims.iat > nowSeconds + ASSERTION_SKEW_SECONDS) {
    throw refused('the assertion is expired');
  }
  const user = peerUser(f.db, peer, claims.sub);
  // There are no shares for this user here. Thus there is no remote user and no session.
  if (!user) throw new HttpError(403, 'nothing_shared', 'there are no shares for this user here');
  return f.db.tx(() => {
    const expires = new Date((claims.exp! + ASSERTION_SKEW_SECONDS) * 1000).toISOString();
    if (!useAssertion(f.db, `${peer.id}:${claims.jti}`, expires)) throw refused('the assertion is already used');
    const vault = vaultNamed(f.db, user.id, HIDDEN_VAULT);
    return {
      token: createSession(f.db, user.id, body.device_name),
      username: user.username,
      vault_id: vault?.id ?? null,
    };
  });
}

/** At the service that owns the share: the peer tells that its user was disabled. Their sessions here end. */
export function remoteUserDisabled(f: Federation, peer: PeerRow, username: string): void {
  const user = peerUser(f.db, peer, username);
  if (!user) return;
  deleteSessionsOf(f.db, user.id);
  f.accessChanged();
}

/**
 * At the home service: tells all the active peers to end the sessions of a
 * user, after the user was disabled or changed their password. The service
 * sends this one time, immediately and in parallel, and does not try again. A
 * device that is still logged in at the home service gets a new session at its
 * next request. A device without a home session cannot.
 */
export async function endSessionsAtPeers(f: Federation, username: string): Promise<void> {
  const peers = activePeers(f.db);
  await Promise.allSettled(
    peers.map((p) =>
      fetchPeer(f.identity, p, 'POST', `/federation/v1/users/${encodeURIComponent(username)}/disabled`).catch(
        (e: unknown) => console.error(`could not tell ${p.name} to end the sessions of ${username}:`, e),
      ),
    ),
  );
}
