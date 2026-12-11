import { type Db, now } from '../db.ts';
import type { PeerInviteRow, PeerRow } from './rows.ts';

// The peers and peer_invites tables (design doc: Federation between
// services): the services this one is peered with, and the invites an admin
// made for peering, their codes only as hashes. A peer's name is unique
// among the active ones, in any letter case.

export const peerById = (db: Db, id: number): PeerRow | undefined =>
  db.get<PeerRow>('SELECT * FROM peers WHERE id = ?', id);

export const activePeerById = (db: Db, id: number): PeerRow | undefined =>
  db.get<PeerRow>("SELECT * FROM peers WHERE id = ? AND state = 'active'", id);

export const activePeerByName = (db: Db, name: string): PeerRow | undefined =>
  db.get<PeerRow>("SELECT * FROM peers WHERE name = ? COLLATE NOCASE AND state = 'active'", name);

/** The active peers, by name. */
export const activePeers = (db: Db): PeerRow[] =>
  db.all<PeerRow>("SELECT * FROM peers WHERE state = 'active' ORDER BY name");

export const activePeerCount = (db: Db): number =>
  db.get<{ n: number }>("SELECT COUNT(*) AS n FROM peers WHERE state = 'active'")!.n;

/** Every peer, the active ones first, for the admin page. */
export const allPeers = (db: Db): PeerRow[] => db.all<PeerRow>("SELECT * FROM peers ORDER BY state = 'ended', name");

export const insertPeer = (
  db: Db,
  p: { name: string; url: string; publicKey: string; createdBy: number | null },
): number =>
  db.run(
    'INSERT INTO peers (name, url, public_key, created_by, created_at) VALUES (?, ?, ?, ?, ?)',
    p.name,
    p.url,
    p.publicKey,
    p.createdBy,
    now(),
  ).id;

export const endPeer = (db: Db, id: number): void =>
  void db.run("UPDATE peers SET state = 'ended', ended_at = ? WHERE id = ? AND state = 'active'", now(), id);

export const insertPeerInvite = (db: Db, codeHash: string, createdBy: number, expiresAt: string): number =>
  db.run(
    'INSERT INTO peer_invites (code_hash, created_by, created_at, expires_at) VALUES (?, ?, ?, ?)',
    codeHash,
    createdBy,
    now(),
    expiresAt,
  ).id;

export const peerInviteByHash = (db: Db, codeHash: string): PeerInviteRow | undefined =>
  db.get<PeerInviteRow>('SELECT * FROM peer_invites WHERE code_hash = ?', codeHash);

export const markPeerInviteUsed = (db: Db, id: number, peerId: number): void =>
  void db.run('UPDATE peer_invites SET used_at = ?, peer_id = ? WHERE id = ?', now(), peerId, id);
