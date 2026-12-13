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

// Shares (design doc: Sharing a folder). The owners of a repo offer, change and
// stop them. The recipient adds them to a vault or leaves them. The recipient
// adds and leaves shares from users of peers in the same way. Each action is
// one function and writes one entry to the audit log.

/** The objects that the share rules use: a subset of the Deps of the routes. */
export interface ShareParts {
  db: Db;
  repos: RepoManager;
  mounts: Mounts;
  audit: AuditLog;
  federation: Federation;
  directory: Directory;
}

/** A share in the audit log: its repo, its folder and its recipient. */
function shareTarget(p: ShareParts, share: ShareRow): string {
  const repo = p.repos.row(share.repo_id)?.url ?? `repo ${share.repo_id}`;
  return `${repo}: ${share.path}, to ${userById(p.db, share.recipient_id)?.username}`;
}

/** A new mount of a vault, as the plugin sees it. */
const mountInfo = (p: ShareParts, vaultId: number, mountId: number): MountInfo | undefined =>
  mountsOf(p.db, p.repos, vaultId).find((m) => m.id === mountId);

/**
 * Offers a folder to a user of this service or of a peer (`name@server`). The
 * user must own the repo of the folder. The folder must exist and must not
 * overlap a different open share of the repo. It must not be shared with that
 * recipient already.
 */
export async function offerShare(
  p: ShareParts,
  user: UserRow,
  b: z.infer<typeof S.ShareBody>,
): Promise<OwnedShareInfo> {
  const row = ownedRepo(p.db, p.repos, b.repo_id, user.id);
  const path = normalizeFolderPath(b.path);
  if (path === '') throw badRequest('you cannot share the root of a repo');
  // `name@server`: a user of a peer service (federation). The service makes a remote user for them here.
  const address = parseAddress(b.recipient);
  const recipient = address
    ? (await remoteRecipient(p.federation, p.directory, address)).user
    : activeUserByName(p.db, b.recipient);
  if (!recipient) throw notFound('user_not_found');
  if (recipient.id === user.id) throw badRequest('you cannot share a folder with yourself');
  const { repo, head } = await p.repos.fresh(row);
  if (!head || (await repo.listTree(head, path)).length === 0) throw notFound('folder_not_found');
  const open = sharesOfRepo(p.db, row.id, ['offered', 'active']);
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

/** A share of a repo that the user owns. 404 for all others. */
export function ownersShare(p: ShareParts, shareId: number, userId: number): ShareRow {
  const share = p.mounts.share(shareId);
  if (!share || !isRepoOwner(p.db, share.repo_id, userId)) throw notFound();
  return share;
}

/** An owner changes the mode of a share. If the recipient is at a peer, the service tells the peer. */
export async function changeShareMode(p: ShareParts, user: UserRow, share: ShareRow, mode: ShareMode): Promise<void> {
  setShareMode(p.db, share.id, mode);
  await sendOfferChange(p.federation, share.id);
  p.audit.record(user.username, 'share.changed', shareTarget(p, share), mode);
}

/**
 * Ends a share: an owner stops it, or its recipient leaves it. Its mounts go
 * away at their next sync. The sessions of a remote recipient end when there
 * are no more shares for them.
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

/** A share that is offered to the user, or that the user added. 404 for all others. */
export function shareOfferedTo(p: ShareParts, shareId: number, userId: number): ShareRow {
  const share = p.mounts.share(shareId);
  if (!share || share.recipient_id !== userId || !['offered', 'active'].includes(share.state)) throw notFound();
  return share;
}

/**
 * The recipient adds a share to one of their vaults, as a separate folder. More
 * than one vault can mount the same share, but each vault only one time. Two
 * folders with the same files in one vault sync against each other.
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

/** An offer from a user of a peer that the user did not leave, with its peer. 404 for all others. */
export function openOffer(p: ShareParts, offerId: number, userId: number): { offer: OfferRow; peer: PeerRow } {
  const own = ownOffer(p.db, offerId, userId);
  if (own.offer.state === 'revoked') throw notFound();
  return own;
}

/** Adds a share from a user of a peer to a vault. The service that owns the share mounts it there for the recipient. */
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

/**
 * Leaves a share from a user of a peer. Its mounts in all the vaults go away at
 * the next sync. Returns true if the service of the owner got the message.
 */
export async function leaveRemoteShare(p: ShareParts, user: UserRow, offerId: number): Promise<boolean> {
  const { offer, peer } = ownOffer(p.db, offerId, user.id);
  const ownerTold = await leaveOffer(p.federation, offer, peer, user.username);
  p.audit.record(user.username, 'share.left', `${offer.shared_by}: ${offer.folder_name}`);
  return ownerTold;
}
