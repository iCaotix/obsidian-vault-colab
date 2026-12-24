import type { CommitRequest, CommitResponse, SyncLimits, TreeResponse } from '@vault-collab/shared';

// The sync engine uses only these interfaces for all external functions. Thus
// it operates the same in Obsidian and in tests with the real service.

export interface LocalFile {
  path: string;
  size: number;
  mtime: number;
}

export interface FileStore {
  /**
   * Includes hidden folders. `folder` is "" for the vault root and, for example,
   * "Trip/" for a mount. `failed` gets each subfolder and file that is there, but
   * that the device cannot examine. Rejects if this is `folder`.
   */
  list(folder: string, failed?: (path: string) => void): Promise<LocalFile[]>;
  stat(path: string): Promise<LocalFile | null>;
  read(path: string): Promise<Uint8Array>;
  /**
   * Makes the parent folders if necessary. The file gets the time `mtime`, or the
   * time of the write. Returns the stat of the file after the write.
   */
  write(path: string, data: Uint8Array, mtime?: number): Promise<LocalFile>;
  /** Makes the file if it does not exist. */
  append(path: string, data: Uint8Array, mtime?: number): Promise<void>;
  /** Rejects if there is a file at `to`. Returns the stat of the copy. */
  copy(from: string, to: string): Promise<LocalFile>;
  remove(path: string): Promise<void>;
  /** Moves the file to the trash of the system. If that is not possible, to the trash folder of the vault. */
  trash(path: string): Promise<void>;
  /** A folder or a file. Rejects if there is one at `to`. */
  rename(from: string, to: string): Promise<void>;
  removeFolder(folder: string): Promise<void>;
  /**
   * Removes a folder if there are no files in it or in its subfolders. A .DS_Store
   * file of Finder has no effect. The folder stays if a subfolder is `excluded`, or
   * if the device cannot list one. `removed` contains each removed folder. `gone`
   * is true if the folder is not there now, also if it was missing before.
   */
  removeEmptyFolder(folder: string, excluded: (path: string) => boolean): Promise<{ removed: string[]; gone: boolean }>;
  exists(path: string): Promise<boolean>;
}

export interface BaseEntry {
  sha: string;
  size: number;
  mtime: number;
}

/** The data of the last successful sync of a mount (docs/design.md, Concepts). */
export interface MountState {
  head: string | null;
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

export interface PieceOptions {
  pieceBytes: number;
  /** `done` is the number of bytes already transferred. */
  progress?: (done: number) => void;
}

export interface SyncApi {
  tree(mountId: number): Promise<TreeResponse>;
  blob(mountId: number, sha: string): Promise<Uint8Array>;
  /** Many small files in one request. The result can be without some of them. */
  blobs(mountId: number, shas: readonly string[]): Promise<Map<string, Uint8Array>>;
  blobPart(mountId: number, sha: string, offset: number, length: number): Promise<Uint8Array>;
  /** For a file larger than the inline limit, before the change that identifies the file by its sha. */
  upload(mountId: number, sha: string, content: Uint8Array, options: PieceOptions): Promise<void>;
  changes(mountId: number, request: CommitRequest): Promise<CommitResponse>;
  /** The paths that the .gitignore files of the repo ignore (docs/design/gitignore.md). */
  ignored(mountId: number, paths: readonly string[]): Promise<string[]>;
}

export interface MountContext {
  id: number;
  /** The vault folder of the mount: "" for the root mount, for example "Trip/" for a share mount. */
  folder: string;
  readOnly: boolean;
  /**
   * The sync never scans, pulls or deletes these vault paths. For the root mount,
   * these are the share mount folders and the state of the plugin. For all the
   * mounts, these are Git metadata and the ignore list.
   */
  exclude: (vaultPath: string) => boolean;
  /** Mount paths where the local version always has priority (workspace files). */
  localWins: (mountPath: string) => boolean;
  /**
   * Mount paths where the version of the vault replaces a different local version,
   * without a conflict copy. It is for the config folder, because a device that
   * joins the vault accepts its settings and plugins.
   */
  vaultWinsOnFirstSync: (mountPath: string) => boolean;
  /** Mount paths of files that get the time of their last change, and not the time of the pull. */
  keepsDate: (mountPath: string) => boolean;
  /**
   * Mount paths of notes that are live now. The service commits them. Thus the
   * sync does not change the file or the base (docs/design/live-editing.md,
   * Sync now and live notes).
   */
  live: (mountPath: string) => boolean;
  /**
   * The last blob that a note had in common with its live document on this device,
   * at the end of its live state. A remote file with this blob contains the live
   * text of this device, and not an edit by a different user.
   */
  liveBase: (mountPath: string) => string | null;
  /** Renames after the last sync, as mount paths. The oldest rename is first. */
  renames: ReadonlyArray<readonly [from: string, to: string]>;
  ownsRename: (from: string, to: string) => boolean;
  /** The names of conflict copies contain it. */
  username: string;
  /** The limits of the service. The sync uses them to divide pushes. */
  limits: SyncLimits;
  /**
   * The limit of the service, or the limit of this device if it is lower. In the
   * config folder of Obsidian, only the limit of the service applies, because all
   * devices must have its settings and plugins. The sync skips larger files.
   */
  maxFileBytes: (vaultPath: string) => number;
  /** The folder of this mount for its downloads. It never syncs, and has a slash at the end. */
  incoming: string;
  progress?: (transfer: Transfer) => void;
  /** Runs before the sync replaces a large file with a new one. The returned function runs after that. */
  replacing?: (vaultPath: string) => () => void;
  deletions: DeletionGuard;
}

/**
 * The device asks before it sends many deletions, and before a deletion makes a
 * shared folder empty (docs/design/sync.md, Deletions).
 */
export interface DeletionGuard {
  /** Above this number of deletions in one sync of the mount, the sync sends none of them. */
  limit: number;
  /** Mount paths of deletions that the user approved. They do not count in the limit. */
  approved: (mountPath: string) => boolean;
  /** Mount paths of deleted files that the user restores. The sync pulls them again. */
  restore: (mountPath: string) => boolean;
  /**
   * Shared folders in this mount, as mount paths with a slash at the end. "" is
   * the full mount, for a recipient. The sync sends no deletion that makes one of
   * them empty.
   */
  shares: readonly string[];
}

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
  /** Vault paths in the config folder where the version of the vault replaced the local version. */
  replaced: string[];
  /** Vault paths of files that are too large. */
  skipped: string[];
  /**
   * Vault paths that are not valid: a `..` or `.git` segment, or a backslash. The
   * service does not send such paths, but the device does not trust it.
   */
  refusedPaths: string[];
  /** Vault paths that did not sync, because only the letter case of their names is different. */
  caseCollisions: string[];
  /** The number of local changes that the sync did not upload because the share is read-only. */
  readOnlyChanges: number;
  /**
   * Vault paths of files that this device could not read or write, and of folders
   * that it could not list. The sync did not change them, here or on the service.
   */
  failed: string[];
  /** Vault paths that the sync wrote or deleted on this device, with the folders that became empty. */
  changedLocally: string[];
  /** Vault paths of local deletions that the sync did not send, because they are more than the limit. */
  heldDeletions: string[];
  /**
   * Vault folders of shares that the local deletions would make empty, with the
   * vault paths of these deletions. The sync did not send them.
   */
  emptiedShares: { folder: string; paths: string[] }[];
  /** The share was revoked or left, and the sync removed the mount from this device. */
  gone: boolean;
  /** If this has a value, the sync changed no local files. */
  paused: PauseReason | null;
}

/**
 * `share_broken`: the shared folder is not in the owner's repo.
 * `branch_missing`: the branch of the repo is not on its host.
 */
export type PauseReason = 'share_broken' | 'branch_missing';
