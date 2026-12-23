import { randomUUID } from 'node:crypto';
import type { FederationSession, PeerAssertion } from '@vault-collab/shared';
import { z } from 'zod';
import { HttpError, notFound } from '../errors.ts';
import { createSession } from '../session.ts';
import { useAssertion } from '../store/federation.ts';
import { activePeerById, activePeerByName } from '../store/peers.ts';
import type { PeerRow } from '../store/rows.ts';
import { deleteSessionEnd, type SessionEnd, sessionEnds } from '../store/session-ends.ts';
import { deleteSessionsOf } from '../store/sessions.ts';
import { vaultNamed } from '../store/vaults.ts';
import { signBytes, verifyBytes } from './identity.ts';
import type { Federation } from './peering.ts';
import { HIDDEN_VAULT } from './shares.ts';
import { fetchPeer, peerUser } from './sign.ts';

// Sessions for remote users (docs/design/federation.md). Jenny logs in only at
// her own service. Her service signs an assertion for her and one peer. The
// peer exchanges it for a session of its remote user jenny@jennys-server, with
// access only to the folders that are shared with her there.

const ASSERTION_SECONDS = 60;
/** The maximum difference between the clocks of the two services. */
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

/** At the home service, for a local user. */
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

/** At the service that owns the share: POST /federation/v1/session. Each assertion is valid for one use. */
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

/** At the service that owns the share: the peer tells that its user was disabled. */
export function remoteUserDisabled(f: Federation, peer: PeerRow, username: string): void {
  const user = peerUser(f.db, peer, username);
  if (!user) return;
  deleteSessionsOf(f.db, user.id);
  f.accessChanged();
}

/**
 * At the home service: tells the active peers to end the sessions of a user. The
 * caller wrote the entries (insertSessionEnds) in the transaction that changed
 * the account. A device that is still logged in at the home service gets a new
 * session at its next request. A device without a home session cannot.
 */
export async function endSessionsAtPeers(f: Federation, username: string): Promise<void> {
  await sendSessionEnds(f, sessionEnds(f.db, username), (end, e) =>
    console.error(`could not tell ${end.name} to end the sessions of ${username}, and tries again:`, e),
  );
}

/** For the timer: the peers that did not answer before. */
export const retrySessionEnds = (f: Federation): Promise<void> =>
  sendSessionEnds(f, sessionEnds(f.db, null), () => undefined);

async function sendSessionEnds(
  f: Federation,
  ends: SessionEnd[],
  failed: (end: SessionEnd, e: unknown) => void,
): Promise<void> {
  await Promise.all(
    ends.map(async (end) => {
      try {
        await fetchPeer(f.identity, end, 'POST', `/federation/v1/users/${encodeURIComponent(end.username)}/disabled`);
      } catch (e) {
        // The peer ended the peering, and thus the sessions, while this service did not get its message.
        const ended = e instanceof HttpError && e.extra.peer_error === 'unknown_peer';
        if (!ended) return failed(end, e);
      }
      // A newer entry for the same user has a different id, and stays.
      deleteSessionEnd(f.db, end.id);
    }),
  );
}
