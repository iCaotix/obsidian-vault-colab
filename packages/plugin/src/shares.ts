import type {
  MeResponse,
  MountInfo,
  OwnedShareInfo,
  Recipient,
  ShareMode,
  ShareState,
  VaultInfo,
} from '@vault-collab/shared';

// Shared folders in this vault (docs/design/accounts.md, Sharing a folder, and
// sync.md).

const isShareMount = (m: MountInfo) => m.kind === 'share' || m.kind === 'remote';

/** Null for a folder inside a shared folder, or for a vault without a repo. */
export function shareableRoot(vault: VaultInfo | null, path: string): MountInfo | null {
  const root = vault?.mounts.find((m) => m.kind === 'root');
  const top = path.split('/')[0];
  if (!root || vault?.mounts.some((m) => isShareMount(m) && m.name === top)) return null;
  return root;
}

export type RenameAction =
  /** A shared folder got a new name at the top level. Its mount gets the new name. */
  | { kind: 'rename-mount'; mountId: number }
  /** Not permitted. The plugin undoes the rename and shows this notice. */
  | { kind: 'undo'; notice: 'share.topLevel' | 'share.unshareFirst' }
  /** A file. The plugin keeps the rename for the next sync. */
  | { kind: 'record' }
  | { kind: 'none' };

/**
 * A shared folder stays at the top level. When a file in it moves with it,
 * nothing changes at the service. If one of the user's own folders contains a
 * shared folder, the user must stop the share before they move the folder.
 */
export function renameAction(
  vault: VaultInfo | null,
  owned: readonly OwnedShareInfo[],
  oldPath: string,
  newPath: string,
  isFolder: boolean,
): RenameAction {
  const shareMounts = vault?.mounts.filter(isShareMount) ?? [];
  const oldTop = oldPath.split('/')[0]!;
  const mount = shareMounts.find((m) => m.name === oldTop);
  if (mount && oldPath === oldTop && isFolder) {
    return newPath.includes('/')
      ? { kind: 'undo', notice: 'share.topLevel' }
      : { kind: 'rename-mount', mountId: mount.id };
  }
  // The contents of a renamed mount folder move with it. The name in the cache
  // can be the old name or the new name. This depends on the sequence of the
  // events.
  const newTop = newPath.split('/')[0]!;
  const rest = (p: string) => p.slice(p.indexOf('/') + 1);
  const mountNames = new Set(shareMounts.map((m) => m.name));
  if (
    oldPath.includes('/') &&
    oldTop !== newTop &&
    rest(oldPath) === rest(newPath) &&
    (mountNames.has(oldTop) || mountNames.has(newTop))
  ) {
    return { kind: 'none' };
  }
  const rootRepo = vault?.mounts.find((m) => m.kind === 'root')?.repo_id;
  const shared = owned.filter((s) => s.repo_id === rootRepo && (s.state === 'offered' || s.state === 'active'));
  if (isFolder && shared.some((s) => s.path.startsWith(`${oldPath}/`))) {
    return { kind: 'undo', notice: 'share.unshareFirst' };
  }
  return isFolder ? { kind: 'none' } : { kind: 'record' };
}

const repoFolder = (path: string) => `${path}/`;

/** As the vault shows it, without the slash at the end. */
export const sharedPath = (share: OwnedShareInfo) => share.path.replace(/\/$/, '');

function sharesFrom(vault: VaultInfo | null, owned: readonly OwnedShareInfo[]): OwnedShareInfo[] {
  const root = vault?.mounts.find((m) => m.kind === 'root')?.repo_id;
  return root == null ? [] : owned.filter((s) => s.repo_id === root && s.state !== 'revoked');
}

/** It controls the items in the menu of the folder. */
export type FolderSharing =
  /** There is one share for each person. */
  | { kind: 'byYou'; shares: OwnedShareInfo[] }
  | { kind: 'withYou'; mount: MountInfo }
  /** It is inside a shared folder. Thus the user cannot share it again. */
  | { kind: 'inside' }
  | { kind: 'none' };

export function folderSharing(vault: VaultInfo | null, owned: readonly OwnedShareInfo[], path: string): FolderSharing {
  const top = path.split('/')[0];
  const mount = vault?.mounts.find((m) => isShareMount(m) && m.name === top);
  if (mount) return path === top ? { kind: 'withYou', mount } : { kind: 'inside' };
  const shares = sharesFrom(vault, owned).filter((s) => s.path === repoFolder(path));
  return shares.length > 0 ? { kind: 'byYou', shares } : { kind: 'none' };
}

export function sharedFolders(
  vault: VaultInfo | null,
  owned: readonly OwnedShareInfo[],
): { byYou: string[]; withYou: string[] } {
  return {
    byYou: [...new Set(sharesFrom(vault, owned).map(sharedPath))],
    withYou: (vault?.mounts ?? []).filter(isShareMount).map((m) => m.name!),
  };
}

/** `remote` is for a folder from a user of a peer service. Its id is the id of the offer. */
export interface IncomingShare {
  id: number;
  remote: boolean;
  shared_by: string;
  folder_name: string;
  mode: ShareMode;
  state: ShareState;
  /** Its folder in this vault, or null if this vault does not have it. */
  folder: string | null;
}

/** Not all of them are in a vault. */
export function incomingShares(
  me: Pick<MeResponse, 'shares_offered' | 'remote_offers'> | null,
  vault: VaultInfo | null,
): IncomingShare[] {
  const mounts = vault?.mounts ?? [];
  const incoming = (remote: boolean, s: Omit<IncomingShare, 'remote' | 'folder'>): IncomingShare => ({
    id: s.id,
    remote,
    shared_by: s.shared_by,
    folder_name: s.folder_name,
    mode: s.mode,
    state: s.state,
    folder: mounts.find((m) => (remote ? m.offer_id : m.share_id) === s.id)?.name ?? null,
  });
  return [
    ...(me?.shares_offered ?? []).map((s) => incoming(false, s)),
    ...(me?.remote_offers ?? []).map((o) => incoming(true, o)),
  ].filter((s) => s.state !== 'revoked');
}

/** Names that start with the text are first. Users who have the folder are not included. */
export function suggestRecipients(
  people: readonly Recipient[],
  query: string,
  taken: readonly string[] = [],
): Recipient[] {
  const q = query.trim().toLowerCase();
  const names = (p: Recipient) => [p.address.toLowerCase(), p.author_name.toLowerCase()];
  const starts = (p: Recipient) => names(p).some((n) => n.startsWith(q));
  const found = people.filter((p) => !taken.includes(p.address) && names(p).some((n) => n.includes(q)));
  return [...found.filter(starts), ...found.filter((p) => !starts(p))];
}
