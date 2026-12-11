import { type MountInfo, normalizeFolderPath, type OwnedShareInfo, type ShareMode } from '@vault-colab/shared';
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

// Shares (design doc: Sharing a folder): offered by a repo's owners, changed
// and stopped by them, added to a vault or left by the recipient; and shares
// from users of peers, added and left the same way. Each action is one
// function, and writes its one entry to the audit log.

/** What the share rules work with: a subset of the routes' Deps. */
export interface ShareParts {
  db: Db;
  repos: RepoManager;
  mounts: Mounts;
  audit: AuditLog;
  federation: Federation;
  directory: Directory;
}

/** A share in the audit log: its repo and folder, and to whom. */
function shareTarget(p: ShareParts, share: ShareRow): string {
  const repo = p.repos.row(share.repo_id)?.url ?? `repo ${share.repo_id}`;
  return `${repo}: ${share.path}, to ${userById(p.db, share.recipient_id)?.username}`;
}

/** A vault's mount, as the plugin sees it, once it is made. */
const mountInfo = (p: ShareParts, vaultId: number, mountId: number): MountInfo | undefined =>
  mountsOf(p.db, p.repos, vaultId).find((m) => m.id === mountId);

/**
 * Offer a folder of a repo the user owns to another user, here or a peer's
 * (`name@server`). The folder must exist, and must not overlap another open
 * share of the repo, nor be shared with that user already.
 */
export async function offerShare(
  p: ShareParts,
  user: UserRow,
  b: z.infer<typeof S.ShareBody>,
): Promise<OwnedShareInfo> {
  const row = ownedRepo(p.db, p.repos, b.repo_id, user.id);
  const path = normalizeFolderPath(b.path);
  if (path === '') throw badRequest("a repo's root cannot be shared");
  // `name@server`: a user of a peer service (federation), made a remote user here.
  const address = parseAddress(b.recipient);
  const recipient = address
    ? (await remoteRecipient(p.federation, p.directory, address)).user
    : activeUserByName(p.db, b.recipient);
  if (!recipient) throw notFound('user_not_found');
  if (recipient.id === user.id) throw badRequest('cannot share with yourself');
  const { repo, head } = await p.repos.fresh(row);
  if (!head || (await repo.listTree(head, path)).length === 0) throw notFound('folder_not_found');
  const open = sharesOfRepo(p.db, row.id, ['offered', 'active']);
  const nested = open.find((s) => s.path !== path && (s.path.startsWith(path) || path.startsWith(s.path)));
  if (nested) throw conflict('nested_share', `overlaps the shared folder ${nested.path}`);
  if (open.some((s) => s.path === path && s.recipient_id === recipient.id)) throw conflict('already_shared');
  const shareId = insertShare(p.db, {
    repoId: row.id,
    path,
    createdBy: user.id,
    recipientId: recipient.id,
    mode: b.mode,
  });
  if (recipient.peer_id !== null) {
    // Her service lists the offer; without that she would never learn of it.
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

/** A share of a repo the user owns; 404 for any other. */
export function ownersShare(p: ShareParts, shareId: number, userId: number): ShareRow {
  const share = p.mounts.share(shareId);
  if (!share || !isRepoOwner(p.db, share.repo_id, userId)) throw notFound();
  return share;
}

/** An owner changes a share's mode; a peer's service hears of it. */
export async function changeShareMode(p: ShareParts, user: UserRow, share: ShareRow, mode: ShareMode): Promise<void> {
  setShareMode(p.db, share.id, mode);
  await sendOfferChange(p.federation, share.id);
  p.audit.record(user.username, 'share.changed', shareTarget(p, share), mode);
}

/**
 * End a share: an owner stops it, or its recipient leaves it. The mounts of
 * it go at their next sync; a remote recipient's sessions end once nothing
 * is shared with them any more.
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

/** A share offered to the user, or one they added; 404 for any other. */
export function shareOfferedTo(p: ShareParts, shareId: number, userId: number): ShareRow {
  const share = p.mounts.share(shareId);
  if (!share || share.recipient_id !== userId || !['offered', 'active'].includes(share.state)) throw notFound();
  return share;
}

/**
 * The recipient adds a share to one of their vaults, as a folder of its own.
 * Several vaults may mount one share, but one vault only once: two folders
 * of the same files would sync against each other.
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

/** An offer from a peer's user that the user has not left, with its peer; 404 for any other. */
export function openOffer(p: ShareParts, offerId: number, userId: number): { offer: OfferRow; peer: PeerRow } {
  const own = ownOffer(p.db, offerId, userId);
  if (own.offer.state === 'revoked') throw notFound();
  return own;
}

/** Add a share from a peer's user to a vault: the owning service mounts it for her there. */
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

/** Leave a share from a peer's user: every vault's mount of it goes at the next sync. Whether its owner heard. */
export async function leaveRemoteShare(p: ShareParts, user: UserRow, offerId: number): Promise<boolean> {
  const { offer, peer } = ownOffer(p.db, offerId, user.id);
  const ownerTold = await leaveOffer(p.federation, offer, peer, user.username);
  p.audit.record(user.username, 'share.left', `${offer.shared_by}: ${offer.folder_name}`);
  return ownerTold;
}
