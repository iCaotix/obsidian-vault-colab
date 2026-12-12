import type {
  MeResponse,
  MountInfo,
  OwnedShareInfo,
  Recipient,
  ShareMode,
  ShareState,
  VaultInfo,
} from '@vault-colab/shared';

// Shared folders in this vault (design doc: Sharing a folder, and Rules for
// edge cases): which folder may be shared and how one is, what a rename means
// for a share, the folders shared with the user, and whom to suggest.

const isShareMount = (m: MountInfo) => m.kind === 'share' || m.kind === 'remote';

/** The root mount a folder can be shared from: none for a folder inside a shared folder, or without a repo. */
export function shareableRoot(vault: VaultInfo | null, path: string): MountInfo | null {
  const root = vault?.mounts.find((m) => m.kind === 'root');
  const top = path.split('/')[0];
  if (!root || vault?.mounts.some((m) => isShareMount(m) && m.name === top)) return null;
  return root;
}

/** What a rename in the vault means for its shares. */
export type RenameAction =
  /** A shared folder renamed at the top level: its mount takes the new name. */
  | { kind: 'rename-mount'; mountId: number }
  /** Not allowed: the rename is undone, with this notice. */
  | { kind: 'undo'; notice: 'share.topLevel' | 'share.unshareFirst' }
  /** A file: the rename is kept for the next sync. */
  | { kind: 'record' }
  | { kind: 'none' };

/**
 * Design doc: Rules for edge cases, the three rename rows. A shared folder
 * stays at the top level; a file in it that moves with it changes nothing
 * at the service; a folder of one's own that holds a shared folder is
 * unshared before it moves.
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
  // Children of a renamed mount folder move with it; nothing changes remotely.
  // The cached name may be the old or the new one, depending on event order.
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

/** A folder of one's own as a repo path names it: with a slash at the end. */
const repoFolder = (path: string) => `${path}/`;

/** A shared folder's path as the vault shows it. */
export const sharedPath = (share: OwnedShareInfo) => share.path.replace(/\/$/, '');

/** The shares of this vault's own folders that have not ended. */
function sharesFrom(vault: VaultInfo | null, owned: readonly OwnedShareInfo[]): OwnedShareInfo[] {
  const root = vault?.mounts.find((m) => m.kind === 'root')?.repo_id;
  return root == null ? [] : owned.filter((s) => s.repo_id === root && s.state !== 'revoked');
}

/** How a folder of the vault is shared, which decides what its menu offers. */
export type FolderSharing =
  /** The user shares it, with one person per share. */
  | { kind: 'byYou'; shares: OwnedShareInfo[] }
  /** It is a folder shared with the user. */
  | { kind: 'withYou'; mount: MountInfo }
  /** It is inside one, so it can't be shared on. */
  | { kind: 'inside' }
  | { kind: 'none' };

export function folderSharing(vault: VaultInfo | null, owned: readonly OwnedShareInfo[], path: string): FolderSharing {
  const top = path.split('/')[0];
  const mount = vault?.mounts.find((m) => isShareMount(m) && m.name === top);
  if (mount) return path === top ? { kind: 'withYou', mount } : { kind: 'inside' };
  const shares = sharesFrom(vault, owned).filter((s) => s.path === repoFolder(path));
  return shares.length > 0 ? { kind: 'byYou', shares } : { kind: 'none' };
}

/** The shared folders of the vault, for their marks in the file explorer. */
export function sharedFolders(
  vault: VaultInfo | null,
  owned: readonly OwnedShareInfo[],
): { byYou: string[]; withYou: string[] } {
  return {
    byYou: [...new Set(sharesFrom(vault, owned).map(sharedPath))],
    withYou: (vault?.mounts ?? []).filter(isShareMount).map((m) => m.name!),
  };
}

/** A folder shared with the user; `remote` for one from a user of a peer service, whose id is the offer's. */
export interface IncomingShare {
  id: number;
  remote: boolean;
  shared_by: string;
  folder_name: string;
  mode: ShareMode;
  state: ShareState;
  /** Its folder in this vault, or null while this vault does not have it. */
  folder: string | null;
}

/** Every folder shared with the user that has not ended, whether a vault has it or not. */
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

/**
 * Whom the share dialog suggests for what is typed: names and usernames that
 * contain it, those that start with it first, without who has the folder already.
 */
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
