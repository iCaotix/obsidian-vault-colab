import type { MountInfo } from '@vault-colab/shared';
import type { Db } from '../db.ts';
import type { RepoManager } from '../repos.ts';
import { mountsInVault, setRootMount } from '../store/mounts.ts';
import { offerWithPeer } from '../store/offers.ts';
import { addOwner } from '../store/owners.ts';
import type { RepoRow, VaultRow } from '../store/rows.ts';
import { shareWithSharer } from '../store/shares.ts';
import type { Mounts } from './mounts.ts';

// Vaults and their mounts (design doc: Vaults): what a vault holds, as the
// plugin sees it, and giving a vault its repo.

/** A vault's mounts, as the plugin sees them: root, shares, and shares from peers. */
export function mountsOf(db: Db, repos: RepoManager, vaultId: number): MountInfo[] {
  return mountsInVault(db, vaultId).map((m): MountInfo => {
    if (m.kind === 'remote') {
      // A share from a peer's user: served by that service, reached with a session there.
      const o = offerWithPeer(db, m.offer_id!)!;
      return {
        id: m.id,
        kind: 'remote',
        name: m.name,
        mode: o.mode,
        shared_by: o.shared_by,
        repo_id: null,
        share_id: null,
        state: o.state === 'revoked' || o.peer_state !== 'active' ? 'revoked' : 'active',
        service: { id: o.peer_id, name: o.name, url: o.url },
        remote_mount_id: m.remote_mount_id!,
        offer_id: m.offer_id!,
      };
    }
    if (m.kind === 'root') {
      const repo = repos.row(m.repo_id!);
      return {
        id: m.id,
        kind: 'root',
        name: null,
        mode: 'rw',
        shared_by: null,
        repo_id: m.repo_id,
        share_id: null,
        state: repo!.state,
      };
    }
    const s = shareWithSharer(db, m.share_id!)!;
    return {
      id: m.id,
      kind: 'share',
      name: m.name,
      mode: s.mode,
      shared_by: s.shared_by,
      repo_id: null,
      share_id: s.id,
      state: s.state,
    };
  });
}

/**
 * Make a repo a vault's root mount, and with `owner`, its user an owner of
 * the repo first. Refused while a share mount of the vault is named like a
 * top-level folder of the repo.
 */
export async function setRoot(
  db: Db,
  mounts: Mounts,
  vault: VaultRow,
  repo: RepoRow,
  owner?: { addedBy: number },
): Promise<void> {
  await mounts.checkRoot(vault.id, repo);
  db.tx(() => {
    if (owner) addOwner(db, repo.id, vault.user_id, owner.addedBy);
    setRootMount(db, vault.id, repo.id);
  });
}
