import type { FederationOffer, FederationUser, RemoteOfferInfo, ShareMode } from '@vault-colab/shared';
import { z } from 'zod';
import type { Db } from '../db.ts';
import { HttpError, notFound } from '../errors.ts';
import { insertShareMount, shareMountIn } from '../store/mounts.ts';
import {
  activateOffer,
  offerOf,
  offerOfShare,
  openOffersTo,
  revokeOffer,
  setOfferMode,
  upsertOffer,
} from '../store/offers.ts';
import { activePeerById, activePeerByName, peerById } from '../store/peers.ts';
import type { OfferRow, PeerRow, ShareRow, UserRow } from '../store/rows.ts';
import { deleteSessionsOf } from '../store/sessions.ts';
import { acceptShare as acceptShareRow, revokeShare, shareById, sharesTo } from '../store/shares.ts';
import { activeLocalUserByName, insertUser, refreshRemoteUser, userById, userByName } from '../store/users.ts';
import { ensureVault } from '../store/vaults.ts';
import type { Directory } from './directory.ts';
import type { Federation } from './peering.ts';
import { fetchPeer, peerUser } from './sign.ts';

// Shares across services (design doc: Federation between services). On the
// service that owns the share, a remote recipient is a row in `users`. An
// example of its name is `jenny@her-server`. The row has a hidden vault, which
// contains the share mounts. The usual code for shares applies to it without
// changes.
//
// The service of the recipient keeps one `remote_offers` row for each share,
// and a mount of the type `remote` after the recipient adds it to a vault.
// Offers, changes, accepts and leaves are signed requests. Each of them has the
// same result if it is sent again.

const USERNAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{1,38}$/;

/** The name of the vault that contains the share mounts of a remote user. Users do not see it. */
export const HIDDEN_VAULT = 'Shared with this user';

export const OfferBody = z.object({
  share_id: z.number().int().positive(),
  recipient: z.string().regex(USERNAME),
  shared_by: z.string().regex(USERNAME),
  folder_name: z.string().min(1).max(200),
  mode: z.enum(['rw', 'ro']),
});
export const OfferChangeBody = z.object({ mode: z.enum(['rw', 'ro']), revoked: z.boolean() });
export const RecipientBody = z.object({ recipient: z.string().regex(USERNAME) });

/** The name of a share's folder when its recipient first sees it: the last segment of its path. */
export const folderName = (path: string) => path.slice(0, -1).split('/').pop() ?? path;

// --- the service that owns the share -----------------------------------------------

/** The two parts of `name@server`. Null for a local username. */
export function parseAddress(address: string): { username: string; server: string } | null {
  const at = address.lastIndexOf('@');
  if (at <= 0) return null;
  return { username: address.slice(0, at), server: address.slice(at + 1).toLowerCase() };
}

/**
 * The remote user of an address. The code makes or updates the user from the
 * directory of the peer, with the hidden vault for their share mounts. If there
 * is a row from an ended peering with the same server name, it moves to the new
 * peer.
 */
export async function remoteRecipient(
  f: Federation,
  directory: Directory,
  address: { username: string; server: string },
): Promise<{ user: UserRow; peer: PeerRow; listed: FederationUser }> {
  const peer = activePeerByName(f.db, address.server);
  if (!peer) throw notFound('user_not_found');
  const listed = (await directory.users(peer)).find((u) => u.username.toLowerCase() === address.username.toLowerCase());
  if (!listed) throw notFound('user_not_found');
  const username = `${listed.username}@${peer.name}`;
  const user = f.db.tx(() => {
    const existing = userByName(f.db, username);
    if (existing && existing.peer_id === null)
      throw new HttpError(409, 'username_taken', `${username} is a local user`);
    if (existing) {
      refreshRemoteUser(f.db, existing.id, peer.id, listed.author_name, listed.author_email);
    } else {
      insertUser(f.db, {
        username,
        passwordHash: '!',
        authorName: listed.author_name,
        authorEmail: listed.author_email,
        peerId: peer.id,
      });
    }
    const row = userByName(f.db, username)!;
    ensureVault(f.db, row.id, HIDDEN_VAULT);
    return row;
  });
  return { user, peer, listed };
}

/** The peer of a remote user, or undefined for a local user. */
export function peerOf(db: Db, userId: number): { peer: PeerRow; username: string } | undefined {
  const row = userById(db, userId);
  if (!row?.peer_id) return undefined;
  const peer = activePeerById(db, row.peer_id);
  if (!peer) return undefined;
  return { peer, username: row.username.slice(0, row.username.lastIndexOf('@')) };
}

/** Sends a new share to the service of the recipient, which lists it with the other offers. */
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
 * Tells the service of the recipient that a share changed: its mode, or its
 * end. The service sends this one time and does not try again. The access check
 * is here. Thus a service that did not get the message only shows the share
 * until the next sync of its user.
 */
export async function sendOfferChange(f: Federation, shareId: number): Promise<void> {
  const share = shareById(f.db, shareId);
  const remote = share && peerOf(f.db, share.recipient_id);
  if (!share || !remote) return;
  try {
    await fetchPeer(f.identity, remote.peer, 'POST', `/federation/v1/offers/${share.id}`, {
      mode: share.mode,
      revoked: share.state === 'revoked',
    });
  } catch (e) {
    console.error(`share ${share.id}: could not tell ${remote.peer.name} about a change:`, e);
  }
}

/**
 * The user of the peer, and the share that is offered to them. 404 for all
 * other shares, and 410 after the end of the share.
 */
function theirShare(f: Federation, peer: PeerRow, shareId: number, recipient: string) {
  const user = peerUser(f.db, peer, recipient);
  const share = shareById(f.db, shareId);
  if (!user || !share || share.recipient_id !== user.id) throw notFound();
  if (share.state === 'revoked') throw new HttpError(410, 'share_gone', 'the share is ended');
  return { user, share };
}

/**
 * POST /federation/v1/shares/{id}/accept: the recipient added the share at
 * their home service. This service mounts it into their hidden vault one time.
 * The devices of the recipient sync with the id of this mount.
 */
export function acceptShare(f: Federation, peer: PeerRow, shareId: number, recipient: string) {
  const { user, share } = theirShare(f, peer, shareId, recipient);
  return f.db.tx(() => {
    const vaultId = ensureVault(f.db, user.id, HIDDEN_VAULT);
    // Names are unique in a vault. Users never see the names in a hidden vault. Thus the share id is sufficient.
    const mountId =
      shareMountIn(f.db, vaultId, share.id) ?? insertShareMount(f.db, vaultId, share.id, `share-${share.id}`);
    if (share.state === 'offered') acceptShareRow(f.db, share.id);
    return { mount_id: mountId, mode: share.mode };
  });
}

/**
 * At the service that owns the share: the sessions of a remote user end when
 * there are no more shares for them. With a new share, they can get a new
 * session.
 */
export function endIdleRemoteSessions(db: Db, userId: number): void {
  if (userById(db, userId)?.peer_id != null && sharesTo(db, userId) === 0) deleteSessionsOf(db, userId);
}

/** POST /federation/v1/shares/{id}/leave: the recipient left the share at their home service. */
export function leaveShare(f: Federation, peer: PeerRow, shareId: number, recipient: string): void {
  try {
    const { share } = theirShare(f, peer, shareId, recipient);
    revokeShare(f.db, share.id);
    endIdleRemoteSessions(f.db, share.recipient_id);
  } catch (e) {
    // The recipient left already. The answer is the same. Thus a second request has no bad effect.
    if (!(e instanceof HttpError && e.status === 410)) throw e;
  }
  f.accessChanged();
}

// --- the service of the recipient -------------------------------------------------

/** POST /federation/v1/offers: a user of the peer offers a share to a user here. */
export function receiveOffer(f: Federation, peer: PeerRow, body: z.infer<typeof OfferBody>): { id: number } {
  const recipient = activeLocalUserByName(f.db, body.recipient);
  if (!recipient) throw notFound('user_not_found');
  const id = upsertOffer(f.db, {
    peerId: peer.id,
    remoteShareId: body.share_id,
    recipientId: recipient.id,
    sharedBy: `${body.shared_by}@${peer.name}`,
    folderName: body.folder_name,
    mode: body.mode,
  });
  return { id };
}

/** POST /federation/v1/offers/{share_id}: the owner changed the mode, or ended the share. */
export function changeOffer(
  f: Federation,
  peer: PeerRow,
  shareId: number,
  body: z.infer<typeof OfferChangeBody>,
): void {
  const offer = offerOfShare(f.db, peer.id, shareId);
  if (!offer) throw notFound();
  if (body.revoked) revokeOffer(f.db, offer.id);
  else setOfferMode(f.db, offer.id, body.mode);
}

/** An offer from a peer to this user, with the peer. 404 for the offers of other users. */
export function ownOffer(db: Db, offerId: number, userId: number): { offer: OfferRow; peer: PeerRow } {
  const offer = offerOf(db, offerId, userId);
  const peer = offer && peerById(db, offer.peer_id);
  if (!offer || !peer) throw notFound();
  return { offer, peer };
}

/**
 * Asks the service that owns the share to mount it for its recipient there.
 * Returns the mount id there, and the mode.
 */
export async function acceptOffer(
  f: Federation,
  offer: OfferRow,
  peer: PeerRow,
  username: string,
): Promise<{ mount_id: number; mode: ShareMode }> {
  if (peer.state !== 'active' || offer.state === 'revoked')
    throw new HttpError(410, 'share_gone', 'the share is ended');
  try {
    const answer = await fetchPeer<{ mount_id: number; mode: ShareMode }>(
      f.identity,
      peer,
      'POST',
      `/federation/v1/shares/${offer.remote_share_id}/accept`,
      { recipient: username },
    );
    activateOffer(f.db, offer.id, answer.mode);
    return answer;
  } catch (e) {
    if (e instanceof HttpError && e.extra.peer_status === 410) {
      revokeOffer(f.db, offer.id);
      throw new HttpError(410, 'share_gone', 'the share is ended');
    }
    throw e;
  }
}

/**
 * Leaves a share from a peer. This service tells the service that owns the
 * share. If that is not possible, the offer still ends here. The access check
 * is at the service that owns the share.
 */
export async function leaveOffer(f: Federation, offer: OfferRow, peer: PeerRow, username: string): Promise<boolean> {
  revokeOffer(f.db, offer.id);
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

/** The offers from peers that a user did not leave, for /me. */
export function remoteOffersOf(db: Db, userId: number): RemoteOfferInfo[] {
  return openOffersTo(db, userId).map((o) => ({
    id: o.id,
    shared_by: o.shared_by,
    folder_name: o.folder_name,
    mode: o.mode,
    state: o.state === 'active' ? 'active' : 'offered',
    service: { id: o.peer_id, name: o.peer_name, url: o.peer_url },
  }));
}
