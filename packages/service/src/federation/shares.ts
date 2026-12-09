import type { FederationOffer, FederationUser, RemoteOfferInfo, ShareMode } from '@vault-colab/shared';
import { z } from 'zod';
import { type Db, now } from '../db.ts';
import { HttpError, notFound } from '../errors.ts';
import type { UserRow } from '../session.ts';
import type { Directory } from './directory.ts';
import type { Federation } from './peering.ts';
import { fetchPeer, type PeerRow, peerUser } from './sign.ts';

// Shares across services (design doc: Federation between services). On the
// owning service a remote recipient is a `users` row named `jenny@her-server`,
// with a hidden vault the share mounts go in; everything that serves the
// share works on it unchanged. Her own service keeps a `remote_offers` row per
// share, and a mount of kind `remote` once she adds it to a vault. Offers,
// changes, accepting and leaving travel as signed requests, and each is safe
// to repeat.

const USERNAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{1,38}$/;

/** The name of the vault a remote user's share mounts go in; nobody sees it. */
export const HIDDEN_VAULT = 'Shared with this user';

interface ShareRow {
  id: number;
  repo_id: number;
  path: string;
  created_by: number;
  recipient_id: number;
  mode: ShareMode;
  state: 'offered' | 'active' | 'broken' | 'revoked';
}

interface OfferRow {
  id: number;
  peer_id: number;
  remote_share_id: number;
  recipient_id: number;
  shared_by: string;
  folder_name: string;
  mode: ShareMode;
  state: 'offered' | 'active' | 'revoked';
}

export const OfferBody = z.object({
  share_id: z.number().int().positive(),
  recipient: z.string().regex(USERNAME),
  shared_by: z.string().regex(USERNAME),
  folder_name: z.string().min(1).max(200),
  mode: z.enum(['rw', 'ro']),
});
export const OfferChangeBody = z.object({ mode: z.enum(['rw', 'ro']), revoked: z.boolean() });
export const RecipientBody = z.object({ recipient: z.string().regex(USERNAME) });

/** A share's folder as its recipient first sees it: the last segment of its path. */
export const folderName = (path: string) => path.slice(0, -1).split('/').pop() ?? path;

// --- the owning service ----------------------------------------------------------

/** `name@server`, split; null for a local username. */
export function parseAddress(address: string): { username: string; server: string } | null {
  const at = address.lastIndexOf('@');
  if (at <= 0) return null;
  return { username: address.slice(0, at), server: address.slice(at + 1).toLowerCase() };
}

/**
 * The remote user an address names, made or refreshed from the peer's
 * directory, with the hidden vault their share mounts go in. A row left from
 * an ended peering with the same server name moves to the new peer.
 */
export async function remoteRecipient(
  f: Federation,
  directory: Directory,
  address: { username: string; server: string },
): Promise<{ user: UserRow; peer: PeerRow; listed: FederationUser }> {
  const peer = f.db.get<PeerRow>(
    "SELECT * FROM peers WHERE name = ? COLLATE NOCASE AND state = 'active'",
    address.server,
  );
  if (!peer) throw notFound('user_not_found');
  const listed = (await directory.users(peer)).find((u) => u.username.toLowerCase() === address.username.toLowerCase());
  if (!listed) throw notFound('user_not_found');
  const username = `${listed.username}@${peer.name}`;
  const user = f.db.tx(() => {
    const existing = f.db.get<UserRow>('SELECT * FROM users WHERE username = ?', username);
    if (existing && existing.peer_id === null)
      throw new HttpError(409, 'username_taken', `${username} is a local user`);
    if (existing) {
      f.db.run(
        "UPDATE users SET peer_id = ?, author_name = ?, author_email = ?, state = 'active' WHERE id = ?",
        peer.id,
        listed.author_name,
        listed.author_email,
        existing.id,
      );
    } else {
      f.db.run(
        `INSERT INTO users (username, password_hash, author_name, author_email, peer_id, created_at)
         VALUES (?, '!', ?, ?, ?, ?)`,
        username,
        listed.author_name,
        listed.author_email,
        peer.id,
        now(),
      );
    }
    const row = f.db.get<UserRow>('SELECT * FROM users WHERE username = ?', username)!;
    f.db.run('INSERT OR IGNORE INTO vaults (user_id, name) VALUES (?, ?)', row.id, HIDDEN_VAULT);
    return row;
  });
  return { user, peer, listed };
}

/** The peer a remote user belongs to, or undefined for a local user. */
export function peerOf(db: Db, userId: number): { peer: PeerRow; username: string } | undefined {
  const row = db.get<{ username: string; peer_id: number | null }>(
    'SELECT username, peer_id FROM users WHERE id = ?',
    userId,
  );
  if (!row?.peer_id) return undefined;
  const peer = db.get<PeerRow>("SELECT * FROM peers WHERE id = ? AND state = 'active'", row.peer_id);
  if (!peer) return undefined;
  return { peer, username: row.username.slice(0, row.username.lastIndexOf('@')) };
}

/** Sends a new share to the recipient's service, which lists it among her offers. */
export async function sendOffer(f: Federation, share: ShareRow, sharedBy: string): Promise<void> {
  const remote = peerOf(f.db, share.recipient_id);
  if (!remote) throw notFound('user_not_found');
  const offer: FederationOffer = {
    share_id: share.id,
    recipient: remote.username,
    shared_by: sharedBy,
    folder_name: folderName(share.path),
    mode: share.mode,
  };
  await fetchPeer(f.identity, remote.peer, 'POST', '/federation/v1/offers', offer);
}

/**
 * Tells the recipient's service that a share changed: its mode, or that it
 * ended. Best effort: access is checked here, so a service that missed it
 * only shows the share a while longer, until its user's next sync here.
 */
export async function sendOfferChange(f: Federation, shareId: number): Promise<void> {
  const share = f.db.get<ShareRow>('SELECT * FROM shares WHERE id = ?', shareId);
  const remote = share && peerOf(f.db, share.recipient_id);
  if (!share || !remote) return;
  try {
    await fetchPeer(f.identity, remote.peer, 'POST', `/federation/v1/offers/${share.id}`, {
      mode: share.mode,
      revoked: share.state === 'revoked',
    });
  } catch (e) {
    console.error(`share ${share.id}: ${remote.peer.name} was not told of a change:`, e);
  }
}

/** The peer's user, and the share offered to them; 404 for anything else, 410 once it ended. */
function theirShare(f: Federation, peer: PeerRow, shareId: number, recipient: string) {
  const user = peerUser(f.db, peer, recipient);
  const share = f.db.get<ShareRow>('SELECT * FROM shares WHERE id = ?', shareId);
  if (!user || !share || share.recipient_id !== user.id) throw notFound();
  if (share.state === 'revoked') throw new HttpError(410, 'share_gone', 'the share has ended');
  return { user, share };
}

/**
 * POST /federation/v1/shares/{id}/accept: the recipient added the share at
 * home. It is mounted into her hidden vault here, once, and the mount's id is
 * what her devices sync against.
 */
export function acceptShare(f: Federation, peer: PeerRow, shareId: number, recipient: string) {
  const { user, share } = theirShare(f, peer, shareId, recipient);
  return f.db.tx(() => {
    f.db.run('INSERT OR IGNORE INTO vaults (user_id, name) VALUES (?, ?)', user.id, HIDDEN_VAULT);
    const vault = f.db.get<{ id: number }>(
      'SELECT id FROM vaults WHERE user_id = ? AND name = ?',
      user.id,
      HIDDEN_VAULT,
    )!;
    let mount = f.db.get<{ id: number }>(
      'SELECT id FROM mounts WHERE vault_id = ? AND share_id = ?',
      vault.id,
      share.id,
    );
    if (!mount) {
      // Names are unique in a vault; a hidden vault's are never shown, so the share id serves.
      mount = f.db.run(
        "INSERT INTO mounts (vault_id, kind, share_id, name) VALUES (?, 'share', ?, ?)",
        vault.id,
        share.id,
        `share-${share.id}`,
      );
    }
    if (share.state === 'offered') {
      f.db.run(
        "UPDATE shares SET state = 'active', accepted_at = COALESCE(accepted_at, ?) WHERE id = ?",
        now(),
        share.id,
      );
    }
    return { mount_id: mount.id, mode: share.mode };
  });
}

/**
 * At the owning service: a remote user's sessions end once nothing is shared
 * with them any more; a new share lets them get a new one.
 */
export function endIdleRemoteSessions(db: Db, userId: number): void {
  const open = db.get<{ n: number; peer_id: number | null }>(
    `SELECT COUNT(s.id) AS n, u.peer_id FROM users u
     LEFT JOIN shares s ON s.recipient_id = u.id AND s.state != 'revoked' WHERE u.id = ?`,
    userId,
  );
  if (open?.peer_id != null && open.n === 0) db.run('DELETE FROM sessions WHERE user_id = ?', userId);
}

/** POST /federation/v1/shares/{id}/leave: the recipient left the share at home. */
export function leaveShare(f: Federation, peer: PeerRow, shareId: number, recipient: string): void {
  try {
    const { share } = theirShare(f, peer, shareId, recipient);
    f.db.run("UPDATE shares SET state = 'revoked', revoked_at = ? WHERE id = ?", now(), share.id);
    endIdleRemoteSessions(f.db, share.recipient_id);
  } catch (e) {
    // Left already: the same answer, so that a repeated request is harmless.
    if (!(e instanceof HttpError && e.status === 410)) throw e;
  }
  f.accessChanged();
}

// --- the recipient's own service -------------------------------------------------

/** POST /federation/v1/offers: a share offered by one of the peer's users to a user here. */
export function receiveOffer(f: Federation, peer: PeerRow, body: z.infer<typeof OfferBody>): { id: number } {
  const recipient = f.db.get<{ id: number }>(
    "SELECT id FROM users WHERE username = ? AND peer_id IS NULL AND state = 'active'",
    body.recipient,
  );
  if (!recipient) throw notFound('user_not_found');
  const sharedBy = `${body.shared_by}@${peer.name}`;
  f.db.run(
    `INSERT INTO remote_offers (peer_id, remote_share_id, recipient_id, shared_by, folder_name, mode, state, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 'offered', ?)
     ON CONFLICT (peer_id, remote_share_id) DO UPDATE SET mode = excluded.mode`,
    peer.id,
    body.share_id,
    recipient.id,
    sharedBy,
    body.folder_name,
    body.mode,
    now(),
  );
  return f.db.get<{ id: number }>(
    'SELECT id FROM remote_offers WHERE peer_id = ? AND remote_share_id = ?',
    peer.id,
    body.share_id,
  )!;
}

/** POST /federation/v1/offers/{share_id}: the owner changed the mode, or ended the share. */
export function changeOffer(
  f: Federation,
  peer: PeerRow,
  shareId: number,
  body: z.infer<typeof OfferChangeBody>,
): void {
  const offer = f.db.get<OfferRow>(
    'SELECT * FROM remote_offers WHERE peer_id = ? AND remote_share_id = ?',
    peer.id,
    shareId,
  );
  if (!offer) throw notFound();
  if (body.revoked) f.db.run("UPDATE remote_offers SET state = 'revoked' WHERE id = ?", offer.id);
  else f.db.run('UPDATE remote_offers SET mode = ? WHERE id = ?', body.mode, offer.id);
}

/** A user's offer from a peer, with the peer; 404 unless it is theirs. */
export function ownOffer(db: Db, offerId: number, userId: number): { offer: OfferRow; peer: PeerRow } {
  const offer = db.get<OfferRow>('SELECT * FROM remote_offers WHERE id = ? AND recipient_id = ?', offerId, userId);
  const peer = offer && db.get<PeerRow>('SELECT * FROM peers WHERE id = ?', offer.peer_id);
  if (!offer || !peer) throw notFound();
  return { offer, peer };
}

/** Asks the owning service to mount the share for its recipient there: the mount id there, and the mode. */
export async function acceptOffer(
  f: Federation,
  offer: OfferRow,
  peer: PeerRow,
  username: string,
): Promise<{ mount_id: number; mode: ShareMode }> {
  if (peer.state !== 'active' || offer.state === 'revoked')
    throw new HttpError(410, 'share_gone', 'the share has ended');
  try {
    const answer = await fetchPeer<{ mount_id: number; mode: ShareMode }>(
      f.identity,
      peer,
      'POST',
      `/federation/v1/shares/${offer.remote_share_id}/accept`,
      { recipient: username },
    );
    f.db.run("UPDATE remote_offers SET state = 'active', mode = ? WHERE id = ?", answer.mode, offer.id);
    return answer;
  } catch (e) {
    if (e instanceof HttpError && e.extra.peer_status === 410) {
      f.db.run("UPDATE remote_offers SET state = 'revoked' WHERE id = ?", offer.id);
      throw new HttpError(410, 'share_gone', 'the share has ended');
    }
    throw e;
  }
}

/**
 * Leaving a share from a peer: the owning service is told, and the offer ends
 * here even when it cannot be; its access check stays the one that counts.
 */
export async function leaveOffer(f: Federation, offer: OfferRow, peer: PeerRow, username: string): Promise<boolean> {
  f.db.run("UPDATE remote_offers SET state = 'revoked' WHERE id = ?", offer.id);
  if (peer.state !== 'active') return false;
  try {
    await fetchPeer(f.identity, peer, 'POST', `/federation/v1/shares/${offer.remote_share_id}/leave`, {
      recipient: username,
    });
    return true;
  } catch {
    return false;
  }
}

/** The offers from peers a user has not left, for /me. */
export function remoteOffersOf(db: Db, userId: number): RemoteOfferInfo[] {
  return db
    .all<OfferRow & { peer_name: string; peer_url: string }>(
      `SELECT o.*, p.name AS peer_name, p.url AS peer_url FROM remote_offers o JOIN peers p ON p.id = o.peer_id
       WHERE o.recipient_id = ? AND o.state != 'revoked' ORDER BY o.id`,
      userId,
    )
    .map((o) => ({
      id: o.id,
      shared_by: o.shared_by,
      folder_name: o.folder_name,
      mode: o.mode,
      state: o.state === 'active' ? 'active' : 'offered',
      service: { id: o.peer_id, name: o.peer_name, url: o.peer_url },
    }));
}
