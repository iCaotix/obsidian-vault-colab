import { normalizeFolderPath, type OwnedShareInfo } from '@vault-colab/shared';
import { Hono } from 'hono';
import { now } from '../db.ts';
import { mountName } from '../domain/mounts.ts';
import { ownedRepo, ownVault } from '../domain/ownership.ts';
import { mountsOf } from '../domain/vaults.ts';
import { badRequest, conflict, notFound } from '../errors.ts';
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
import { body, type Deps, type Env, param } from '../http/context.ts';
import * as S from '../http/schemas.ts';
import { isRepoOwner } from '../store/owners.ts';
import type { ShareRow } from '../store/rows.ts';
import { activeUserByName } from '../store/users.ts';

// Shares (design doc: Sharing a folder): offered by a repo's owners, changed
// and stopped by them, added to a vault or left by the recipient; and shares
// from users of peers, added and left the same way.

export function shareRoutes(deps: Deps) {
  const r = new Hono<Env>();
  const { db, repos, mounts, audit, federation, directory } = deps;

  r.post('/shares', async (c) => {
    const user = c.get('user');
    const b = await body(c, S.ShareBody);
    const row = ownedRepo(db, repos, b.repo_id, user.id);
    const path = normalizeFolderPath(b.path);
    if (path === '') throw badRequest("a repo's root cannot be shared");
    // `name@server`: a user of a peer service (federation), made a remote user here.
    const address = parseAddress(b.recipient);
    const recipient = address
      ? (await remoteRecipient(federation, directory, address)).user
      : activeUserByName(db, b.recipient);
    if (!recipient) throw notFound('user_not_found');
    if (recipient.id === user.id) throw badRequest('cannot share with yourself');
    const { repo, head } = await repos.fresh(row);
    if (!head || (await repo.listTree(head, path)).length === 0) throw notFound('folder_not_found');
    const open = db.all<ShareRow>("SELECT * FROM shares WHERE repo_id = ? AND state IN ('offered', 'active')", row.id);
    const nested = open.find((s) => s.path !== path && (s.path.startsWith(path) || path.startsWith(s.path)));
    if (nested) throw conflict('nested_share', `overlaps the shared folder ${nested.path}`);
    if (open.some((s) => s.path === path && s.recipient_id === recipient.id)) throw conflict('already_shared');
    const { id: shareId } = db.run(
      "INSERT INTO shares (repo_id, path, created_by, recipient_id, mode, state, created_at) VALUES (?, ?, ?, ?, ?, 'offered', ?)",
      row.id,
      path,
      user.id,
      recipient.id,
      b.mode,
      now(),
    );
    if (recipient.peer_id !== null) {
      // Her service lists the offer; without that she would never learn of it.
      try {
        await sendOffer(federation, mounts.share(shareId)!, user.username);
      } catch (e) {
        db.run('DELETE FROM shares WHERE id = ?', shareId);
        throw e;
      }
    }
    audit.record(user.username, 'share.offered', `${row.url}: ${path}`, `to ${recipient.username}, ${b.mode}`);
    const info: OwnedShareInfo = {
      id: shareId,
      repo_id: row.id,
      path,
      recipient: recipient.username,
      mode: b.mode,
      state: 'offered',
    };
    return c.json(info, 201);
  });

  /** A share in the audit log: its repo and folder, and to whom. */
  const shareTarget = (share: ShareRow) => {
    const repo = repos.row(share.repo_id)?.url ?? `repo ${share.repo_id}`;
    const to = db.get<{ username: string }>('SELECT username FROM users WHERE id = ?', share.recipient_id)?.username;
    return `${repo}: ${share.path}, to ${to}`;
  };

  r.patch('/shares/:id', async (c) => {
    const share = mounts.share(param(c, 'id'));
    if (!share || !isRepoOwner(db, share.repo_id, c.get('user').id)) throw notFound();
    const { mode } = await body(c, S.PatchShareBody);
    db.run('UPDATE shares SET mode = ? WHERE id = ?', mode, share.id);
    await sendOfferChange(federation, share.id);
    audit.record(c.get('user').username, 'share.changed', shareTarget(share), mode);
    return c.body(null, 204);
  });

  r.delete('/shares/:id', async (c) => {
    const userId = c.get('user').id;
    const share = mounts.share(param(c, 'id'));
    if (!share || (share.recipient_id !== userId && !isRepoOwner(db, share.repo_id, userId))) throw notFound();
    db.run("UPDATE shares SET state = 'revoked', revoked_at = ? WHERE id = ?", now(), share.id);
    endIdleRemoteSessions(db, share.recipient_id);
    await sendOfferChange(federation, share.id);
    if (share.state !== 'revoked') {
      const left = share.recipient_id === userId;
      audit.record(c.get('user').username, left ? 'share.left' : 'share.stopped', shareTarget(share));
    }
    return c.body(null, 204);
  });

  r.post('/shares/:id/mounts', async (c) => {
    const user = c.get('user');
    const share = mounts.share(param(c, 'id'));
    if (!share || share.recipient_id !== user.id || !['offered', 'active'].includes(share.state)) throw notFound();
    const b = await body(c, S.MountBody);
    const vault = ownVault(db, b.vault_id, user.id);
    // Several vaults may mount one share, but one vault only once: two folders
    // of the same files would sync against each other.
    if (db.get('SELECT 1 AS x FROM mounts WHERE vault_id = ? AND share_id = ?', vault.id, share.id)) {
      throw conflict('already_mounted', 'this folder is already in that vault');
    }
    const name = mountName(b.name);
    await mounts.checkName(vault.id, name);
    const { id: mountId } = db.tx(() => {
      db.run(
        "UPDATE shares SET state = 'active', accepted_at = COALESCE(accepted_at, ?) WHERE id = ?",
        now(),
        share.id,
      );
      return db.run(
        "INSERT INTO mounts (vault_id, kind, share_id, name) VALUES (?, 'share', ?, ?)",
        vault.id,
        share.id,
        name,
      );
    });
    audit.record(user.username, 'share.added', shareTarget(share), `into ${vault.name} as ${name}`);
    return c.json(
      mountsOf(db, repos, vault.id).find((m) => m.id === mountId),
      201,
    );
  });

  // --- shares from peers (federation) ----------------------------------------------

  /** Add a share from a peer's user to a vault: the owning service mounts it for her there. */
  r.post('/offers/:id/mounts', async (c) => {
    const user = c.get('user');
    const { offer, peer } = ownOffer(db, param(c, 'id'), user.id);
    if (offer.state === 'revoked') throw notFound();
    const b = await body(c, S.MountBody);
    const vault = ownVault(db, b.vault_id, user.id);
    if (db.get('SELECT 1 AS x FROM mounts WHERE vault_id = ? AND offer_id = ?', vault.id, offer.id)) {
      throw conflict('already_mounted', 'this folder is already in that vault');
    }
    const name = mountName(b.name);
    await mounts.checkName(vault.id, name);
    const remote = await acceptOffer(federation, offer, peer, user.username);
    const { id: mountId } = db.run(
      "INSERT INTO mounts (vault_id, kind, offer_id, remote_mount_id, name) VALUES (?, 'remote', ?, ?, ?)",
      vault.id,
      offer.id,
      remote.mount_id,
      name,
    );
    audit.record(
      user.username,
      'share.added',
      `${offer.shared_by}: ${offer.folder_name}`,
      `into ${vault.name} as ${name}`,
    );
    return c.json(
      mountsOf(db, repos, vault.id).find((m) => m.id === mountId),
      201,
    );
  });

  /** Leave a share from a peer's user: every vault's mount of it goes at the next sync. */
  r.delete('/offers/:id', async (c) => {
    const user = c.get('user');
    const { offer, peer } = ownOffer(db, param(c, 'id'), user.id);
    const ownerTold = await leaveOffer(federation, offer, peer, user.username);
    audit.record(user.username, 'share.left', `${offer.shared_by}: ${offer.folder_name}`);
    return c.json({ owner_told: ownerTold });
  });

  return r;
}
