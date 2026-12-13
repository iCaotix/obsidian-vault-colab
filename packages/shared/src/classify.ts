// The decision for each file in the three-way sync (design doc: Sync algorithm,
// the classification table). Each argument is a Git blob sha. It is null when
// the file does not exist on that side. A null base means that no sync included
// the file.

export type SyncAction =
  /** No action is necessary. */
  | 'none'
  /** The local file changed and the remote file did not change: send an update. */
  | 'push-update'
  /** The file is local but not remote: send a create. */
  | 'push-create'
  /** The local file is deleted and the remote file did not change: send a delete. */
  | 'push-delete'
  /** The remote file changed (or is there again) and the local file did not change: download it. */
  | 'pull'
  /** The remote file is deleted and the local file did not change: delete the local file. */
  | 'delete-local'
  /** The two sides have the same content: record it as the new base. */
  | 'record-base'
  /** The two sides deleted the file: remove the base. */
  | 'drop-base'
  /** The two sides changed to different content: three-way merge or conflict copy. */
  | 'merge';

export function classify(base: string | null, local: string | null, remote: string | null): SyncAction {
  if (local === remote) {
    if (local === null) return base === null ? 'none' : 'drop-base';
    return local === base ? 'none' : 'record-base';
  }

  if (base === null) {
    if (local === null) return 'pull';
    if (remote === null) return 'push-create';
    return 'merge';
  }

  const localChanged = local !== base;
  const remoteChanged = remote !== base;

  if (localChanged && !remoteChanged) return local === null ? 'push-delete' : 'push-update';
  if (!localChanged && remoteChanged) return remote === null ? 'delete-local' : 'pull';

  // The two sides changed, with different results. An edit has priority over a deletion.
  if (local === null) return 'pull';
  if (remote === null) return 'push-create';
  return 'merge';
}
