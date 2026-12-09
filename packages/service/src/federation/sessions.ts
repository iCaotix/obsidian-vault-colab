import { randomUUID } from 'node:crypto';
import type { FederationSession, PeerAssertion } from '@vault-colab/shared';
import { z } from 'zod';
import { now } from '../db.ts';
import { HttpError, notFound } from '../errors.ts';
import { createSession } from '../session.ts';
import { signBytes, verifyBytes } from './identity.ts';
import type { Federation } from './peering.ts';
import { HIDDEN_VAULT } from './shares.ts';
import { fetchPeer, type PeerRow, peerUser } from './sign.ts';

// Sessions for remote users (design doc: Federation between services). Jenny
// logs in at her own service only. For a peer that shares folders with her,
// her plugin asks her service for an assertion: a minute's token, signed by
// her service, naming her and that peer. The peer checks it and answers a
// session of its remote user jenny@jennys-server, which reaches only what is
// shared with her there. Each assertion works once.

/** How long an assertion is good for, from when it was made. */
const ASSERTION_SECONDS = 60;
/** How far the two services' clocks may differ for an assertion. */
const ASSERTION_SKEW_SECONDS = 60;

interface AssertionClaims {
  /** The home service's name. */
  iss: string;
  /** The service the session is for. */
  aud: string;
  /** The user's username at home. */
  sub: string;
  iat: number;
  exp: number;
  jti: string;
}

export const SessionBody = z.object({
  assertion: z.string().min(1).max(2000),
  device_name: z.string().min(1).max(200),
});

/** At home: an assertion for a local user, for one active peer. */
export function makeAssertion(f: Federation, peerId: number, username: string): PeerAssertion {
  const peer = f.db.get<PeerRow>("SELECT * FROM peers WHERE id = ? AND state = 'active'", peerId);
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
 * At the owning service: POST /federation/v1/session. Checks the assertion's
 * signature against its issuer's stored key, its audience, its time and that
 * it was not used before, then answers a session of that peer's remote user.
 */
export function redeemAssertion(
  f: Federation,
  body: z.infer<typeof SessionBody>,
  nowSeconds = Math.floor(Date.now() / 1000),
): FederationSession {
  const [encoded, signature, extra] = body.assertion.split('.');
  if (!encoded || !signature || extra !== undefined) throw refused('the assertion is malformed');
  const payload = Buffer.from(encoded, 'base64url');
  let claims: Partial<AssertionClaims>;
  try {
    claims = JSON.parse(payload.toString('utf8')) as Partial<AssertionClaims>;
  } catch {
    throw refused('the assertion is malformed');
  }
  if (
    typeof claims.iss !== 'string' ||
    typeof claims.aud !== 'string' ||
    typeof claims.sub !== 'string' ||
    typeof claims.iat !== 'number' ||
    typeof claims.exp !== 'number' ||
    typeof claims.jti !== 'string' ||
    claims.jti.length > 100
  ) {
    throw refused('the assertion is malformed');
  }
  const peer = f.db.get<PeerRow>("SELECT * FROM peers WHERE name = ? COLLATE NOCASE AND state = 'active'", claims.iss);
  if (!peer) throw refused(`no active peering with ${claims.iss}`);
  if (!verifyBytes(peer.public_key, payload, signature)) throw refused(`the assertion is not signed by ${peer.name}`);
  if (claims.aud !== f.identity.name) throw refused(`the assertion is for ${claims.aud}, not this service`);
  if (nowSeconds > claims.exp + ASSERTION_SKEW_SECONDS || claims.iat > nowSeconds + ASSERTION_SKEW_SECONDS) {
    throw refused('the assertion has expired');
  }
  const user = peerUser(f.db, peer, claims.sub);
  // Nothing is shared with them here: no remote user, and so no session.
  if (!user) throw new HttpError(403, 'nothing_shared', 'nothing is shared with this user here');
  return f.db.tx(() => {
    f.db.run('DELETE FROM assertion_uses WHERE expires_at < ?', now());
    const expires = new Date((claims.exp! + ASSERTION_SKEW_SECONDS) * 1000).toISOString();
    const used = f.db.run(
      'INSERT OR IGNORE INTO assertion_uses (jti, expires_at) VALUES (?, ?)',
      `${peer.id}:${claims.jti}`,
      expires,
    );
    if (used.changes === 0) throw refused('the assertion was used already');
    const vault = f.db.get<{ id: number }>(
      'SELECT id FROM vaults WHERE user_id = ? AND name = ?',
      user.id,
      HIDDEN_VAULT,
    );
    return {
      token: createSession(f.db, user.id, body.device_name),
      username: user.username,
      vault_id: vault?.id ?? null,
    };
  });
}

/** At the owning service: the peer says its user was disabled, so their sessions here end. */
export function remoteUserDisabled(f: Federation, peer: PeerRow, username: string): void {
  const user = peerUser(f.db, peer, username);
  if (!user) return;
  f.db.run('DELETE FROM sessions WHERE user_id = ?', user.id);
  f.accessChanged();
}

/**
 * At home: tell every active peer to end a user's sessions there, when the
 * user was disabled or changed their password. Best effort, at once and in
 * parallel. A device still logged in at home gets a new session at its next
 * request; one whose home session ended can't.
 */
export async function endSessionsAtPeers(f: Federation, username: string): Promise<void> {
  const peers = f.db.all<PeerRow>("SELECT * FROM peers WHERE state = 'active'");
  await Promise.allSettled(
    peers.map((p) =>
      fetchPeer(f.identity, p, 'POST', `/federation/v1/users/${encodeURIComponent(username)}/disabled`).catch(
        (e: unknown) => console.error(`${p.name} was not told to end the sessions of ${username}:`, e),
      ),
    ),
  );
}
