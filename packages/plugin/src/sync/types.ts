import type { CommitRequest, CommitResponse, SyncLimits, TreeResponse } from '@vault-colab/shared';

// The sync engine talks to the outside world only through these interfaces,
// so it runs the same inside Obsidian and in tests against the real service.

export interface LocalFile {
  /** Vault path. */
  path: string;
  size: number;
  mtime: number;
}

export interface FileStore {
  /** Every file below `folder` ("" for the vault root, "Trip/" for a mount), hidden folders included. */
  list(folder: string): Promise<LocalFile[]>;
  stat(path: string): Promise<LocalFile | null>;
  read(path: string): Promise<Uint8Array>;
  /** Creates parent folders as needed; returns the file's stat after writing. */
  write(path: string, data: Uint8Array): Promise<LocalFile>;
  /** Adds to the end of a file, which it makes when there is none. */
  append(path: string, data: Uint8Array): Promise<void>;
  /** Copies a file; refused when there is one at `to`. Answers the copy's stat. */
  copy(from: string, to: string): Promise<LocalFile>;
  remove(path: string): Promise<void>;
  /** Rename a folder or file; refused when there is one at `to`. */
  rename(from: string, to: string): Promise<void>;
  /** Remove `folder` and everything in it. */
  removeFolder(folder: string): Promise<void>;
  /** Remove `folder` if nothing is in it, Finder's .DS_Store aside; true when it went. */
  removeEmptyFolder(folder: string): Promise<boolean>;
  exists(path: string): Promise<boolean>;
}

export interface BaseEntry {
  sha: string;
  size: number;
  mtime: number;
}

/** What the device knew about a mount after its last successful sync (design doc: Base). */
export interface MountState {
  head: string | null;
  /** Keyed by mount path. */
  files: Record<string, BaseEntry>;
}

export interface StateStore {
  load(mountId: number): Promise<MountState | null>;
  save(mountId: number, state: MountState): Promise<void>;
  clear(mountId: number): Promise<void>;
  /** Base content of text files, addressed by blob sha, so merges work offline. */
  readBase(sha: string): Promise<Uint8Array | null>;
  writeBase(sha: string, data: Uint8Array): Promise<void>;
  /** Drop stored base content not referenced by `keep`. */
  gcBase(keep: ReadonlySet<string>): Promise<void>;
}

/** How a large file goes to the service or comes from it. */
export interface PieceOptions {
  pieceBytes: number;
  /** Bytes there already, before each piece. */
  progress?: (done: number) => void;
}

export interface SyncApi {
  tree(mountId: number): Promise<TreeResponse>;
  blob(mountId: number, sha: string): Promise<Uint8Array>;
  /** A part of a blob too large for one answer. */
  blobPart(mountId: number, sha: string, offset: number, length: number): Promise<Uint8Array>;
  /** A file larger than the inline limit, raw and in pieces, before the change that names it by sha. */
  upload(mountId: number, sha: string, content: Uint8Array, options: PieceOptions): Promise<void>;
  /** Into the service's working copy. */
  changes(mountId: number, request: CommitRequest): Promise<CommitResponse>;
}

export interface MountContext {
  id: number;
  /** Vault folder of the mount: "" for the root mount, "Trip/" for a share mount. */
  folder: string;
  readOnly: boolean;
  /**
   * Vault paths left out of sync in both directions: never scanned, pulled or
   * deleted. Share-mount folders and the plugin's own state, for the root
   * mount; Git metadata and the ignore list, for every mount.
   */
  exclude: (vaultPath: string) => boolean;
  /** Mount paths where the local version always wins (workspace files). */
  localWins: (mountPath: string) => boolean;
  /**
   * Mount paths where, on this device's first sync of the mount, the vault's
   * version replaces a different local one, without a conflict copy: the
   * config folder, whose settings and plugins a device joining the vault takes.
   */
  vaultWinsOnFirstSync: (mountPath: string) => boolean;
  /**
   * Mount paths of notes that are live right now: the service commits them,
   * so the sync leaves file and base alone (design doc: Sync now and live notes).
   */
  live: (mountPath: string) => boolean;
  /**
   * The blob a note last had in common with its live document on this
   * device, when it left live; null when there is none. A remote file that
   * holds exactly that is this device's own live typing, not anyone's edit.
   */
  liveBase: (mountPath: string) => string | null;
  /** Renames seen since the last sync, as mount paths, oldest first. */
  renames: ReadonlyArray<readonly [from: string, to: string]>;
  /** True when a rename between these two vault paths belongs to this mount. */
  ownsRename: (from: string, to: string) => boolean;
  /** Used in conflict copy names. */
  username: string;
  /** The service's limits: files above maxFileBytes are skipped, pushes are split by the others. */
  limits: SyncLimits;
  /**
   * The largest file synced at a vault path: the service's limit, or this
   * device's own where it is lower, except in Obsidian's config folder, whose
   * settings and plugins every device needs. Larger files are skipped.
   */
  maxFileBytes: (vaultPath: string) => number;
  /** Where large downloads wait until they are whole: a folder of this mount's own that never syncs, with a slash. */
  incoming: string;
  /** Told how far a large file has come, for the status bar. */
  progress?: (transfer: Transfer) => void;
  /** Told before a large file is replaced by moving another into its place; the answer is called afterwards. */
  replacing?: (vaultPath: string) => () => void;
}

/** A large file on its way. */
export interface Transfer {
  direction: 'send' | 'receive';
  vaultPath: string;
  done: number;
  size: number;
}

export interface MountResult {
  pulled: number;
  pushed: number;
  deletedLocally: number;
  merged: number;
  /** Vault paths of conflict copies written in this run. */
  conflicts: string[];
  /** Vault paths in the config folder whose local version the vault's replaced, on this device's first sync. */
  replaced: string[];
  /** Vault paths skipped as too large. */
  skipped: string[];
  /**
   * Vault paths left alone because they fail the path check: a `..` or `.git`
   * segment, a backslash. From the service only when the repo holds such tree
   * entries, which the service itself leaves out.
   */
  refusedPaths: string[];
  /** Vault paths left out of this run because the service refused them: their names differ only in letter case. */
  caseCollisions: string[];
  /** Local changes that a read-only share kept from uploading. */
  readOnlyChanges: number;
  /** Local changes not uploaded because the service lost push access to the repo; the pulls still ran. */
  noPush: number;
  /** Vault paths the sync wrote or deleted on this device, the folders it emptied included. */
  changedLocally: string[];
  /** The share was revoked or left; the mount was cleaned up locally. */
  gone: boolean;
  /** Set when the mount is paused and nothing was changed locally. */
  paused: PauseReason | null;
}

/**
 * `share_broken`: the shared folder is missing from the owner's repo.
 * `branch_missing`: the repo's branch is gone from its host.
 */
export type PauseReason = 'share_broken' | 'branch_missing';
