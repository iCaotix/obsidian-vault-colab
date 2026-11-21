// The per-file decision of the three-way sync (design doc: Sync algorithm,
// the classification table). Every argument is a Git blob sha, or null when
// the file does not exist on that side (or, for the base, was never synced).

export type SyncAction =
  /** Nothing to do. */
  | 'none'
  /** Local changed, remote did not: send an update. */
  | 'push-update'
  /** Local has a file the remote lacks: send a create. */
  | 'push-create'
  /** Local deleted, remote unchanged: send a delete. */
  | 'push-delete'
  /** Remote changed (or reappeared), local did not change: download it. */
  | 'pull'
  /** Remote deleted, local unchanged: delete the local file. */
  | 'delete-local'
  /** Both sides reached the same content: record it as the new base. */
  | 'record-base'
  /** Both sides deleted it: forget the base. */
  | 'drop-base'
  /** Both sides changed to different content: three-way merge or conflict copy. */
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

  // Both changed, to different results. An edit wins over a delete.
  if (local === null) return 'pull';
  if (remote === null) return 'push-create';
  return 'merge';
}
