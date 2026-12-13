// The classification table of the design doc (Sync algorithm). Each argument is
// a Git blob sha. It is null when the file does not exist on that side. A null
// base means that no sync included the file.

export type SyncAction =
  | 'none'
  | 'push-update'
  | 'push-create'
  | 'push-delete'
  | 'pull'
  | 'delete-local'
  | 'record-base'
  | 'drop-base'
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

  // An edit has priority over a deletion.
  if (local === null) return 'pull';
  if (remote === null) return 'push-create';
  return 'merge';
}
