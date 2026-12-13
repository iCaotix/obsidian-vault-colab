import type { CommitRequest, CommitResponse, SyncLimits, TreeResponse } from '@vault-colab/shared';

// The sync engine uses only these interfaces for all external functions. Thus
// it operates the same in Obsidian and in tests with the real service.

export interface LocalFile {
  /** The vault path. */
  path: string;
  size: number;
  mtime: number;
}

export interface FileStore {
  /**
   * All the files below `folder`, with hidden folders. `folder` is "" for the
   * vault root and, for example, "Trip/" for a mount.
   */
  list(folder: string): Promise<LocalFile[]>;
  stat(path: string): Promise<LocalFile | null>;
  read(path: string): Promise<Uint8Array>;
  /** Makes the parent folders if necessary. Returns the stat of the file after the write. */
  write(path: string, data: Uint8Array): Promise<LocalFile>;
  /** Adds data to the end of a file. Makes the file if it does not exist. */
  append(path: string, data: Uint8Array): Promise<void>;
  /** Copies a file. Rejects if there is a file at `to`. Returns the stat of the copy. */
  copy(from: string, to: string): Promise<LocalFile>;
  remove(path: string): Promise<void>;
  /** Renames a folder or a file. Rejects if there is one at `to`. */
  rename(from: string, to: string): Promise<void>;
  /** Remove `folder` and all its contents. */
  removeFolder(folder: string): Promise<void>;
  /**
   * Remove `folder` if it is empty. A .DS_Store file of Finder has no effect.
   * Returns true if the folder was removed.
   */
  removeEmptyFolder(folder: string): Promise<boolean>;
  exists(path: string): Promise<boolean>;
}

export interface BaseEntry {
  sha: string;
  size: number;
  mtime: number;
}

/** The data that the device had about a mount after its last successful sync (design doc: Base). */
export interface MountState {
  head: string | null;
  /** The keys are mount paths. */
  files: Record<string, BaseEntry>;
}

export interface StateStore {
  load(mountId: number): Promise<MountState | null>;
  save(mountId: number, state: MountState): Promise<void>;
  clear(mountId: number): Promise<void>;
  /** The base content of text files, by blob sha. Thus merges operate offline. */
  readBase(sha: string): Promise<Uint8Array | null>;
  writeBase(sha: string, data: Uint8Array): Promise<void>;
  /** Delete the stored base content that is not in `keep`. */
  gcBase(keep: ReadonlySet<string>): Promise<void>;
}

/** The options for the transfer of a large file to the service or from it. */
export interface PieceOptions {
  pieceBytes: number;
  /** The number of bytes already transferred, before each piece. */
  progress?: (done: number) => void;
}

export interface SyncApi {
  tree(mountId: number): Promise<TreeResponse>;
  blob(mountId: number, sha: string): Promise<Uint8Array>;
  /** A part of a blob that is too large for one answer. */
  blobPart(mountId: number, sha: string, offset: number, length: number): Promise<Uint8Array>;
  /**
   * Uploads a file larger than the inline limit, as raw bytes and in pieces.
   * Use this before the change that identifies the file by its sha.
   */
  upload(mountId: number, sha: string, content: Uint8Array, options: PieceOptions): Promise<void>;
  /** Sends changes to the working copy of the service. */
  changes(mountId: number, request: CommitRequest): Promise<CommitResponse>;
}

export interface MountContext {
  id: number;
  /** The vault folder of the mount: "" for the root mount, for example "Trip/" for a share mount. */
  folder: string;
  readOnly: boolean;
  /**
   * Vault paths that do not sync in the two directions. The sync never scans,
   * pulls or deletes them. For the root mount, these are the share mount
   * folders and the state of the plugin. For all the mounts, these are Git
   * metadata and the ignore list.
   */
  exclude: (vaultPath: string) => boolean;
  /** Mount paths where the local version always has priority (workspace files). */
  localWins: (mountPath: string) => boolean;
  /**
   * Mount paths where the version of the vault replaces a different local
   * version, without a conflict copy. This applies only to the first sync of
   * the mount on this device. It is for the config folder, because a device
   * that joins the vault accepts its settings and plugins.
   */
  vaultWinsOnFirstSync: (mountPath: string) => boolean;
  /**
   * Mount paths of notes that are live now. The service commits them. Thus the
   * sync does not change the file or the base (design doc: Sync now and live
   * notes).
   */
  live: (mountPath: string) => boolean;
  /**
   * The last blob that a note had in common with its live document on this
   * device, at the end of its live state. Null when there is none. A remote
   * file with this blob contains the live text of this device, and not an edit
   * by a different user.
   */
  liveBase: (mountPath: string) => string | null;
  /** Renames after the last sync, as mount paths. The oldest rename is first. */
  renames: ReadonlyArray<readonly [from: string, to: string]>;
  /** True when a rename between these two vault paths belongs to this mount. */
  ownsRename: (from: string, to: string) => boolean;
  /** The names of conflict copies contain it. */
  username: string;
  /** The limits of the service. The sync skips files above maxFileBytes and uses the other limits to divide pushes. */
  limits: SyncLimits;
  /**
   * The largest file that syncs at a vault path. This is the limit of the
   * service, or the limit of this device if it is lower. In the config folder
   * of Obsidian, only the limit of the service applies, because all devices
   * must have its settings and plugins. The sync skips larger files.
   */
  maxFileBytes: (vaultPath: string) => number;
  /**
   * The folder where large downloads wait until they are complete. It belongs
   * to this mount, never syncs, and has a slash at the end.
   */
  incoming: string;
  /** Gets the progress of the transfer of a large file, for the status bar. */
  progress?: (transfer: Transfer) => void;
  /** Runs before the sync replaces a large file with a new one. The returned function runs after that. */
  replacing?: (vaultPath: string) => () => void;
}

/** The transfer of a large file. */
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
  /** Vault paths of the conflict copies that this run wrote. */
  conflicts: string[];
  /**
   * Vault paths in the config folder where the version of the vault replaced
   * the local version, on the first sync of this device.
   */
  replaced: string[];
  /** Vault paths that the sync skipped because the files are too large. */
  skipped: string[];
  /**
   * Vault paths that the sync ignored because they are not valid: a `..` or
   * `.git` segment, or a backslash. Such paths come from the service only if
   * the repo contains such tree entries. The service does not include them.
   */
  refusedPaths: string[];
  /**
   * Vault paths that are not in this run because the service rejected them.
   * Only the letter case of their names is different.
   */
  caseCollisions: string[];
  /** The number of local changes that the sync did not upload because the share is read-only. */
  readOnlyChanges: number;
  /**
   * The number of local changes that the sync did not upload because the
   * service lost push access to the repo. The pulls continued.
   */
  noPush: number;
  /** Vault paths that the sync wrote or deleted on this device, with the folders that became empty. */
  changedLocally: string[];
  /** The share was revoked or left, and the sync removed the mount from this device. */
  gone: boolean;
  /** Has a value when the mount is paused. Then there were no local changes. */
  paused: PauseReason | null;
}

/**
 * `share_broken`: the shared folder is not in the owner's repo.
 * `branch_missing`: the branch of the repo is not on its host.
 */
export type PauseReason = 'share_broken' | 'branch_missing';
