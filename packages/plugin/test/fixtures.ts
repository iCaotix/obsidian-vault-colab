import type { MountInfo, OwnedShareInfo, RepoInfo, VaultInfo } from '@vault-colab/shared';
import type { MountResult } from '../src/sync/types.ts';

// Small rows of the service's answers, for the tests of the plugin's texts and
// decisions. Each test gives only the values that are important for it.

export const mount = (m: Partial<MountInfo> & Pick<MountInfo, 'id' | 'kind'>): MountInfo => ({
  name: null,
  mode: 'rw',
  shared_by: null,
  repo_id: null,
  state: 'active',
  ...m,
});

export const vault = (...mounts: MountInfo[]): VaultInfo => ({ id: 1, name: 'Notes', mounts });

export const repo = (r: Partial<RepoInfo> & Pick<RepoInfo, 'id'>): RepoInfo => ({
  url: `https://git.example/${r.id}.git`,
  branch: 'main',
  auth_kind: 'https',
  public_key: null,
  state: 'ok',
  state_detail: null,
  size_bytes: 0,
  size_alert_step: 1024 ** 3,
  autosave: 'night',
  autosave_idle_minutes: 120,
  ignore: '',
  owners: [],
  ...r,
});

export const owned = (s: Partial<OwnedShareInfo> & Pick<OwnedShareInfo, 'id' | 'path'>): OwnedShareInfo => ({
  repo_id: 7,
  recipient: 'bob',
  mode: 'rw',
  state: 'active',
  ...s,
});

export const result = (r: Partial<MountResult> = {}): MountResult => ({
  pulled: 0,
  pushed: 0,
  deletedLocally: 0,
  merged: 0,
  conflicts: [],
  skipped: [],
  refusedPaths: [],
  replaced: [],
  caseCollisions: [],
  readOnlyChanges: 0,
  noPush: 0,
  changedLocally: [],
  gone: false,
  paused: null,
  ...r,
});
