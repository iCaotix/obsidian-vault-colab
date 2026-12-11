import type { MountInfo, OwnedShareInfo, VaultInfo } from '@vault-colab/shared';
import { t } from './i18n/index.ts';

// Shared folders in this vault (design doc: Sharing a folder, and Rules for
// edge cases): which folder may be shared, what a rename means for a share,
// and the list of folders shared with the user.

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

/** The folders shared with the user in this vault, for the settings: name, owner, and read only. */
export function sharedWithYouText(vault: VaultInfo | null): string {
  return (
    vault?.mounts
      .filter(isShareMount)
      .map(
        (m) =>
          t('settings.sharedFrom', { name: m.name!, owner: m.shared_by ?? '' }) +
          (m.mode === 'ro' ? t('settings.readOnlySuffix') : ''),
      )
      .join(', ') || t('settings.none')
  );
}
