import type { ShareMode } from '@vault-collab/shared';
import { type Db, now } from '../db.ts';
import type { OfferRow } from './rows.ts';

// Shares that users of peers offered to users here (federation). The share and
// the access to it stay at the service that owns the share.

/** Undefined for the offers to other users. */
export const offerOf = (db: Db, id: number, userId: number): OfferRow | undefined =>
  db.get<OfferRow>('SELECT * FROM remote_offers WHERE id = ? AND recipient_id = ?', id, userId);

export const offerOfShare = (db: Db, peerId: number, remoteShareId: number): OfferRow | undefined =>
  db.get<OfferRow>('SELECT * FROM remote_offers WHERE peer_id = ? AND remote_share_id = ?', peerId, remoteShareId);

export const offerWithPeer = (db: Db, id: number) =>
  db.get<{
    mode: ShareMode;
    state: OfferRow['state'];
    shared_by: string;
    peer_id: number;
    name: string;
    url: string;
    peer_state: string;
  }>(
    `SELECT o.mode, o.state, o.shared_by, o.peer_id, p.name, p.url, p.state AS peer_state
     FROM remote_offers o JOIN peers p ON p.id = o.peer_id WHERE o.id = ?`,
    id,
  );

/** The offers that the user did not leave. */
export const openOffersTo = (db: Db, userId: number) =>
  db.all<OfferRow & { peer_name: string; peer_url: string }>(
    `SELECT o.*, p.name AS peer_name, p.url AS peer_url FROM remote_offers o JOIN peers p ON p.id = o.peer_id
     WHERE o.recipient_id = ? AND o.state != 'revoked' ORDER BY o.id`,
    userId,
  );

/** Offered or active. */
export const openOfferCountTo = (db: Db, userId: number): number =>
  db.get<{ n: number }>(
    "SELECT COUNT(*) AS n FROM remote_offers WHERE recipient_id = ? AND state IN ('offered', 'active')",
    userId,
  )!.n;

/** If the share is offered again, only its mode changes. Returns the id of the offer. */
export function upsertOffer(
  db: Db,
  o: {
    peerId: number;
    remoteShareId: number;
    recipientId: number;
    sharedBy: string;
    folderName: string;
    mode: ShareMode;
  },
): number {
  db.run(
    `INSERT INTO remote_offers (peer_id, remote_share_id, recipient_id, shared_by, folder_name, mode, state, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 'offered', ?)
     ON CONFLICT (peer_id, remote_share_id) DO UPDATE SET mode = excluded.mode`,
    o.peerId,
    o.remoteShareId,
    o.recipientId,
    o.sharedBy,
    o.folderName,
    o.mode,
    now(),
  );
  return offerOfShare(db, o.peerId, o.remoteShareId)!.id;
}

export const setOfferMode = (db: Db, id: number, mode: ShareMode): void =>
  void db.run('UPDATE remote_offers SET mode = ? WHERE id = ?', mode, id);

export const activateOffer = (db: Db, id: number, mode: ShareMode): void =>
  void db.run("UPDATE remote_offers SET state = 'active', mode = ? WHERE id = ?", mode, id);

export const revokeOffer = (db: Db, id: number): void =>
  void db.run("UPDATE remote_offers SET state = 'revoked' WHERE id = ?", id);

export const revokeOffersOfPeer = (db: Db, peerId: number): void =>
  void db.run("UPDATE remote_offers SET state = 'revoked' WHERE peer_id = ? AND state != 'revoked'", peerId);
