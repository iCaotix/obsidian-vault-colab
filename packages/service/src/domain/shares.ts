import { type MountInfo, normalizeFolderPath, type OwnedShareInfo, type ShareMode } from '@vault-collab/shared';
import type { z } from 'zod';
import type { Db } from '../db.ts';
import { badRequest, conflict, notFound } from '../errors.ts';
import type { Directory } from '../federation/directory.ts';
import type { Federation } from '../federation/peering.ts';
import {
  acceptOffer,
  endIdleRemoteSessions,
  leaveOffer,
  ownOffer,
  parseAddress,
  remoteRecipient,
  sendOffer,
  sendOfferChange,
} from '../federation/shares.ts';
import type * as S from '../http/schemas.ts';
import type { RepoManager } from '../repos.ts';
import type { AuditLog } from '../store/audit.ts';
import { insertRemoteMount, insertShareMount, offerMountIn, shareMountIn } from '../store/mounts.ts';
import { isRepoOwner } from '../store/owners.ts';
import type { OfferRow, PeerRow, ShareRow, UserRow } from '../store/rows.ts';
import { acceptShare, deleteShare, insertShare, revokeShare, setShareMode, sharesOfRepo } from '../store/shares.ts';
import { activeUserByName, userById } from '../store/users.ts';
import { type Mounts, mountName } from './mounts.ts';
import { ownedRepo, ownVault } from './ownership.ts';
import { mountsOf } from './vaults.ts';

// Shares (docs/design/accounts.md, Sharing a folder). Each action is one
// function and writes one entry to the audit log.

export interface ShareParts {
  db: Db;
  repos: RepoManager;
  mounts: Mounts;
  audit: AuditLog;
  federation: Federation;
  directory: Directory;
}

/** The text for the audit log. */
function shareTarget(p: ShareParts, share: ShareRow): string {
  const repo = p.repos.row(share.repo_id)?.url ?? `repo ${share.repo_id}`;
  return `${repo}: ${share.path}, to ${userById(p.db, share.recipient_id)?.username}`;
}

const mountInfo = (p: ShareParts, vaultId: number, mountId: number): MountInfo | undefined =>
  mountsOf(p.db, p.repos, vaultId).find((m) => m.id === mountId);

/**
 * The recipient is a user of this service or of a peer (`name@server`). The
 * folder must not overlap a different open share of the repo.
 */
export async function offerShare(
  p: ShareParts,
  user: UserRow,
  b: z.infer<typeof S.ShareBody>,
): Promise<OwnedShareInfo> {
  const row = ownedRepo(p.db, p.repos, b.repo_id, user.id);
  const path = normalizeFolderPath(b.path);
  if (path === '') throw badRequest('you cannot share the root of a repo');
  // The service makes a remote user for a user of a peer (federation).
  const address = parseAddress(b.recipient);
  const recipient = address
    ? (await remoteRecipient(p.federation, p.directory, address)).user
    : activeUserByName(p.db, b.recipient);
  if (!recipient) throw notFound('user_not_found');
  if (recipient.id === user.id) throw badRequest('you cannot share a folder with yourself');
  const { repo, head } = await p.repos.fresh(row);
  if (!head || (await repo.listTree(head, path)).length === 0) throw notFound('folder_not_found');
  // A broken share is active again when its folder is back.
  const open = sharesOfRepo(p.db, row.id, ['offered', 'active', 'broken']);
  const nested = open.find((s) => s.path !== path && (s.path.startsWith(path) || path.startsWith(s.path)));
  if (nested) throw conflict('nested_share', `this folder overlaps the shared folder ${nested.path}`);
  if (open.some((s) => s.path === path && s.recipient_id === recipient.id)) throw conflict('already_shared');
  const shareId = insertShare(p.db, {
    repoId: row.id,
    path,
    createdBy: user.id,
    recipientId: recipient.id,
    mode: b.mode,
  });
  if (recipient.peer_id !== null) {
    // The service of the recipient lists the offer. Without this, the recipient does not know about it.
    try {
      await sendOffer(p.federation, p.mounts.share(shareId)!, user.username);
    } catch (e) {
      deleteShare(p.db, shareId);
      throw e;
    }
  }
  p.audit.record(user.username, 'share.offered', `${row.url}: ${path}`, `to ${recipient.username}, ${b.mode}`);
  return { id: shareId, repo_id: row.id, path, recipient: recipient.username, mode: b.mode, state: 'offered' };
}

/** 404 if the user does not own the repo. */
export function ownersShare(p: ShareParts, shareId: number, userId: number): ShareRow {
  const share = p.mounts.share(shareId);
  if (!share || !isRepoOwner(p.db, share.repo_id, userId)) throw notFound();
  return share;
}

export async function changeShareMode(p: ShareParts, user: UserRow, share: ShareRow, mode: ShareMode): Promise<void> {
  setShareMode(p.db, share.id, mode);
  await sendOfferChange(p.federation, share.id);
  p.audit.record(user.username, 'share.changed', shareTarget(p, share), mode);
}

/**
 * An owner stops the share, or its recipient leaves it. Its mounts go away at
 * their next sync. The sessions of a remote recipient end when there are no more
 * shares for them.
 */
export async function endShare(p: ShareParts, user: UserRow, shareId: number): Promise<void> {
  const share = p.mounts.share(shareId);
  if (!share || (share.recipient_id !== user.id && !isRepoOwner(p.db, share.repo_id, user.id))) throw notFound();
  revokeShare(p.db, share.id);
  endIdleRemoteSessions(p.db, share.recipient_id);
  await sendOfferChange(p.federation, share.id);
  if (share.state !== 'revoked') {
    const left = share.recipient_id === user.id;
    p.audit.record(user.username, left ? 'share.left' : 'share.stopped', shareTarget(p, share));
  }
}

/** 404 for all other shares. */
export function shareOfferedTo(p: ShareParts, shareId: number, userId: number): ShareRow {
  const share = p.mounts.share(shareId);
  if (!share || share.recipient_id !== userId || !['offered', 'active'].includes(share.state)) throw notFound();
  return share;
}

/**
 * Each vault can mount a share only one time, because two folders with the same
 * files in one vault sync against each other.
 */
export async function addShare(
  p: ShareParts,
  user: UserRow,
  share: ShareRow,
  b: z.infer<typeof S.MountBody>,
): Promise<MountInfo | undefined> {
  const vault = ownVault(p.db, b.vault_id, user.id);
  if (shareMountIn(p.db, vault.id, share.id) !== undefined) {
    throw conflict('already_mounted', 'this folder is already in that vault');
  }
  const name = mountName(b.name);
  await p.mounts.checkName(vault.id, name);
  const mountId = p.db.tx(() => {
    acceptShare(p.db, share.id);
    return insertShareMount(p.db, vault.id, share.id, name);
  });
  p.audit.record(user.username, 'share.added', shareTarget(p, share), `into ${vault.name} as ${name}`);
  return mountInfo(p, vault.id, mountId);
}

// --- shares from peers (federation) ----------------------------------------------

/** 404 for an offer to a different user, or an offer that the user left. */
export function openOffer(p: ShareParts, offerId: number, userId: number): { offer: OfferRow; peer: PeerRow } {
  const own = ownOffer(p.db, offerId, userId);
  if (own.offer.state === 'revoked') throw notFound();
  return own;
}

/** The service that owns the share mounts it there for the recipient. */
export async function addRemoteShare(
  p: ShareParts,
  user: UserRow,
  { offer, peer }: { offer: OfferRow; peer: PeerRow },
  b: z.infer<typeof S.MountBody>,
): Promise<MountInfo | undefined> {
  const vault = ownVault(p.db, b.vault_id, user.id);
  if (offerMountIn(p.db, vault.id, offer.id) !== undefined) {
    throw conflict('already_mounted', 'this folder is already in that vault');
  }
  const name = mountName(b.name);
  await p.mounts.checkName(vault.id, name);
  const remote = await acceptOffer(p.federation, offer, peer, user.username);
  const mountId = insertRemoteMount(p.db, vault.id, offer.id, remote.mount_id, name);
  p.audit.record(
    user.username,
    'share.added',
    `${offer.shared_by}: ${offer.folder_name}`,
    `into ${vault.name} as ${name}`,
  );
  return mountInfo(p, vault.id, mountId);
}

/** The mounts go away at the next sync. Returns true if the service of the owner got the message. */
export async function leaveRemoteShare(p: ShareParts, user: UserRow, offerId: number): Promise<boolean> {
  const { offer, peer } = ownOffer(p.db, offerId, user.id);
  const ownerTold = await leaveOffer(p.federation, offer, peer, user.username);
  p.audit.record(user.username, 'share.left', `${offer.shared_by}: ${offer.folder_name}`);
  return ownerTold;
}
