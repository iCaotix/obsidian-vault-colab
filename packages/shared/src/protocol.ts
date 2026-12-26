// The JSON structures that the plugin and the service send to each other
// (docs/design/api.md). Field names are in snake_case in the JSON.

/** Defaults. A service gives the limits that it uses in `MeResponse.limits`. */
export const LIMITS = {
  maxFileBytes: 25 * 1024 * 1024,
  maxChangesPerCommit: 50,
  /** Inline content of one request, in base64. */
  maxCommitBytes: 8 * 1024 * 1024,
  /**
   * The largest file that a commit request contains inline. The plugin uploads a
   * larger file first (POST /mounts/{id}/blobs/{sha}). Thus the service streams
   * the file to disk and does not hold it in memory.
   */
  maxInlineBytes: 1024 * 1024,
  /**
   * The plugin uploads and downloads a larger file in pieces of this size. On
   * phones and tablets, Obsidian's requestUrl uses all the memory if one request
   * contains a large file.
   */
  pieceBytes: 4 * 1024 * 1024,
  /** One request for many files (GET /mounts/{id}/blobs) gets a maximum of this number of files. */
  maxBatchFiles: 100,
  /** One request for many files gets a maximum of this number of bytes. Each file is at most maxInlineBytes. */
  maxBatchBytes: 8 * 1024 * 1024,
} as const;

export interface ServiceLimits {
  max_file_bytes: number;
  max_commit_bytes: number;
  max_inline_bytes: number;
  max_piece_bytes: number;
  max_changes_per_commit: number;
  /** The largest web page (docs/design/web-pages.md). */
  max_snapshot_bytes: number;
  /** All the web pages of one user together. */
  snapshot_quota_bytes: number;
}

export interface SyncLimits {
  maxFileBytes: number;
  maxCommitBytes: number;
  maxInlineBytes: number;
  pieceBytes: number;
  maxChangesPerCommit: number;
}

export function syncLimits(reported: ServiceLimits): SyncLimits {
  return {
    maxFileBytes: reported.max_file_bytes,
    maxCommitBytes: reported.max_commit_bytes,
    maxInlineBytes: reported.max_inline_bytes,
    pieceBytes: reported.max_piece_bytes,
    maxChangesPerCommit: reported.max_changes_per_commit,
  };
}

export type ShareMode = 'rw' | 'ro';
export type MountKind = 'root' | 'share' | 'remote';
export type RepoState = 'unverified' | 'ok' | 'no_push' | 'unreachable';
export type ShareState = 'offered' | 'active' | 'broken' | 'revoked';

// --- accounts -------------------------------------------------------------

export interface UserInfo {
  id: number;
  username: string;
  author_name: string;
  author_email: string;
  is_admin: boolean;
}

export interface LoginRequest {
  username: string;
  password: string;
  device_name: string;
}

export interface LoginResponse {
  token: string;
  user: UserInfo;
}

export interface RegisterRequest {
  invite: string;
  username: string;
  password: string;
  author_name: string;
  author_email?: string;
}

export interface SessionInfo {
  id: number;
  device_name: string;
  created_at: string;
  last_used_at: string;
  expires_at: string;
  current: boolean;
}

export interface InviteResponse {
  id: string;
  /** The service shows the token only one time. */
  token: string;
  expires_at: string;
}

// --- setup links ------------------------------------------------------------

/**
 * The Obsidian link action of a setup link (docs/design/accounts.md, Setup links):
 * `obsidian://vault-collab-setup?service=<url>&code=<code>`.
 */
export const SETUP_ACTION = 'vault-collab-setup';

/** The plugin version, for the sessions list of the admin page. */
export const CLIENT_VERSION_HEADER = 'x-vault-collab-version';

export function setupLink(serviceUrl: string, code: string): string {
  return `obsidian://${SETUP_ACTION}?service=${encodeURIComponent(serviceUrl)}&code=${encodeURIComponent(code)}`;
}

/**
 * A pasted setup link: the full link, or only the code. If it is only the code,
 * the service address comes from a different source. Null for other text.
 */
export function parseSetupLink(text: string): { service: string | null; code: string } | null {
  const trimmed = text.trim();
  if (/^[A-Za-z0-9_-]{16,200}$/.test(trimmed)) return { service: null, code: trimmed };
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol !== 'obsidian:' || url.hostname !== SETUP_ACTION) return null;
  const code = url.searchParams.get('code') ?? '';
  if (!/^[A-Za-z0-9_-]{16,200}$/.test(code)) return null;
  return { service: url.searchParams.get('service') || null, code };
}

/** POST /setup. */
export interface SetupRequest {
  code: string;
  device_name: string;
}

export interface SetupResponse extends LoginResponse {
  /** The vault of the link. The device uses it and does not ask. */
  vault_id: number | null;
}

/** POST /setup-links: a setup link for one more device of the same user. */
export interface OwnSetupLinkRequest {
  /** Null if the device must ask. */
  vault_id: number | null;
}

/** The service shows the code only in this answer. */
export interface SetupLinkInfo {
  id: number;
  code: string;
  link: string;
  /** The link as a QR code: `size` modules on each side, and an SVG path of the dark modules. */
  qr: { size: number; path: string };
  username: string;
  author_name: string;
  /** Null if the device must ask. */
  vault: string | null;
  service_url: string;
  expires_at: string;
}

// --- vaults, repos, shares, mounts -----------------------------------------

export interface MountInfo {
  id: number;
  kind: MountKind;
  /** The top-level folder of a share mount. Null for the root mount. */
  name: string | null;
  mode: ShareMode;
  shared_by: string | null;
  /** Root mounts only. Null for share mounts, because the recipient must not know their repo. */
  repo_id: number | null;
  /** Share mounts: the plugin uses it to offer a share only to vaults that do not have it. */
  share_id?: number | null;
  state: RepoState | ShareState;
  /**
   * Remote mounts (federation): the files are at that service, in the mount
   * `remote_mount_id`. The device gets access to them with a session from POST
   * /peers/{service.id}/assertion.
   */
  service?: PeerService;
  remote_mount_id?: number;
  /** Remote mounts: the same as `share_id`, for the offer. */
  offer_id?: number;
}

/** A peer service. The id is its id at this service. */
export interface PeerService {
  id: number;
  name: string;
  url: string;
}

/**
 * A share that a user of a peer service offers (federation). Its id is the id
 * of the offer, not of a share. POST /offers/{id}/mounts adds it, and DELETE
 * /offers/{id} leaves it.
 */
export interface RemoteOfferInfo {
  id: number;
  /** `marcel@marcels-server`. */
  shared_by: string;
  folder_name: string;
  mode: ShareMode;
  state: 'offered' | 'active';
  service: PeerService;
}

export interface VaultInfo {
  id: number;
  name: string;
  mounts: MountInfo[];
}

export interface RepoInfo {
  id: number;
  url: string;
  branch: string;
  /** `none` is only for local test remotes. */
  auth_kind: 'ssh' | 'https' | 'none';
  public_key: string | null;
  state: RepoState;
  /** The reason for the state, or a note, for example about a history that changed. */
  state_detail: string | null;
  size_bytes: number | null;
  /** The plugin warns the owners each time that size_bytes passes a multiple of this value. */
  size_alert_step: number;
  autosave: AutosaveMode;
  autosave_idle_minutes: number;
  /** Repo paths, in the syntax of a device's ignore list. */
  ignore: string;
  owners: string[];
  /** Null when the repo does not use Git LFS (docs/design/git-lfs.md). */
  lfs: RepoLfsInfo | null;
}

export interface RepoLfsInfo {
  /** The file extensions that go to LFS, in the lines of .gitattributes that the service writes. */
  types: string[];
  /** Other LFS lines of .gitattributes, for example a folder. The service applies them, but does not change them. */
  other: string[];
  /** The files in LFS in the working copy, and their total size. */
  files: number;
  bytes: number;
}

/** The file types for LFS when an owner sets it to on. */
export const DEFAULT_LFS_TYPES = [
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'heic',
  'pdf',
  'mp3',
  'm4a',
  'wav',
  'ogg',
  'flac',
  'mp4',
  'mov',
  'webm',
  'mkv',
  'zip',
] as const;

/** The service merges these files and edits notes live. Thus they never go to LFS. */
export const NOT_LFS_TYPES = ['md', 'canvas', 'base'] as const;

export type AutosaveMode = 'night' | 'idle' | 'off';

/** A share as the owners of its repo see it. */
export interface OwnedShareInfo {
  id: number;
  repo_id: number;
  path: string;
  recipient: string;
  mode: ShareMode;
  state: ShareState;
}

/** A share as its recipient sees it, without the repo and without the full path. */
export interface OfferedShareInfo {
  id: number;
  shared_by: string;
  folder_name: string;
  mode: ShareMode;
  state: ShareState;
}

export interface MeResponse {
  user: UserInfo;
  vaults: VaultInfo[];
  repos: RepoInfo[];
  shares_owned: OwnedShareInfo[];
  shares_offered: OfferedShareInfo[];
  remote_offers: RemoteOfferInfo[];
  limits: ServiceLimits;
  /** The newest is first. */
  snapshots: OwnSnapshotInfo[];
}

// --- web pages (docs/design/web-pages.md) --------------------------------------

/** An encrypted snapshot of a note or a folder, without its title and its key. */
export interface SnapshotInfo {
  id: string;
  size_bytes: number;
  created_at: string;
  /** The time of the last update. Null for a page that was never updated. */
  updated_at: string | null;
  /** Null for never. */
  expires_at: string | null;
}

/** What the devices of the user need for the link and for an update. PUT /snapshots/{id}/share replaces it. */
export interface SnapshotShare {
  key: string;
  title: string;
  /** The vault path of the note or the folder. Null if it is not known. Then no device can update the page. */
  path: string | null;
  /** The vault of the path. Null also after the deletion of the vault. */
  vault_id: number | null;
}

/** In /me, only for the user of the page. */
export interface OwnSnapshotInfo extends SnapshotInfo {
  /** Null if the service has no key for the page. */
  share: SnapshotShare | null;
}

/** POST /snapshots. The device then sends the bytes in pieces to /snapshots/{id}/data. */
export interface SnapshotRequest {
  size_bytes: number;
  /** Null for never. */
  expires_days: number | null;
  share: SnapshotShare;
}

/**
 * POST /snapshots/{id}/update. The answer has its own id, only for the pieces.
 * After the last piece, the page with the first id has the new content.
 */
export interface SnapshotUpdateRequest {
  size_bytes: number;
}

/** POST /snapshots/{id}/data?offset=. The snapshot is complete when `received` is its size. */
export interface SnapshotPieceResponse {
  received: number;
}

/** The times until deletion that the plugin offers, in days. Null is never. */
export const SNAPSHOT_DAYS = [1, 7, 30, null] as const;

// --- sync -----------------------------------------------------------------

export interface TreeFile {
  /** Relative to the mount. */
  path: string;
  sha: string;
  size: number;
  /** The time of the last change, in milliseconds. */
  mtime: number;
}

export interface TreeResponse {
  /** The commit of the working copy. Null while the repo has no files. */
  head: string | null;
  files: TreeFile[];
  /** The mount paths that are synced but not saved (docs/design/working-copy.md). */
  unsaved: string[];
  /**
   * The part of the repo's ignore list for this mount, as mount paths. A device
   * does not sync these paths, because the service discards changes to them.
   */
  ignore: string;
  /**
   * The version of the .gitignore rules for this mount. If it is not null, the
   * device asks for its new files (POST /mounts/{id}/ignored) before it sends them.
   */
  gitignore?: string | null;
}

/** POST /mounts/{id}/ignored: files that are not in the tree, as mount paths. */
export interface IgnoredRequest {
  paths: string[];
}

export interface IgnoredResponse {
  /** The paths that the .gitignore files of the repo ignore. */
  paths: string[];
}

/**
 * `sha` is the blob that the client expects to replace. New content comes in one
 * of two fields: `content` is base64, and `blob` is the sha of a file that this
 * user uploaded to the repo (POST /mounts/{id}/blobs/{sha}). A rename has new
 * content only if the content changed. `mtime` is the time of the file on the
 * device, in milliseconds.
 */
export type ChangeOp =
  | { op: 'create'; path: string; content?: string; blob?: string; mtime?: number }
  | { op: 'update'; path: string; sha: string; content?: string; blob?: string; mtime?: number }
  | { op: 'delete'; path: string; sha: string }
  | { op: 'rename'; from_path: string; path: string; sha: string; content?: string; blob?: string; mtime?: number };

/** The next piece starts at `received`. */
export interface PieceResponse {
  received: number;
}

/** The answer to the last piece. A change uses the sha to identify the file. */
export interface UploadResponse {
  sha: string;
  size: number;
}

export interface CommitRequest {
  changes: ChangeOp[];
}

export interface CommitResponse {
  head: string;
}

export interface UnsavedChanger {
  username: string;
  author_name: string;
  /** Sent or typed. The user with the most bytes is first, and is the author of the save. */
  bytes: number;
  changed_at: string;
}

export interface UnsavedFile {
  path: string;
  /**
   * A rename is one entry when Git finds it by content and the two paths are in
   * the mount. A save or a revert of one of the paths includes the two paths.
   */
  change: 'added' | 'changed' | 'deleted' | 'renamed';
  /** For a rename: the mount path on the branch. */
  old_path?: string;
  /** The blob on the branch, or null for an added file. A blob read of the mount accepts this sha. */
  old_sha: string | null;
  /** The blob in the working copy, or null for a deleted file. */
  new_sha: string | null;
  /** With the sizes, a device reads only the content that it can show. */
  old_size: number | null;
  new_size: number | null;
  /**
   * The content is the same, and only its form in Git changed: it moved into
   * Git LFS or out of it, or its file mode changed. There is no diff.
   */
  same_content?: true;
  changed_by: UnsavedChanger[];
}

/** GET /mounts/{id}/unsaved (docs/design/working-copy.md, Reviewing before a save). */
export interface UnsavedResponse {
  head: string | null;
  files: UnsavedFile[];
}

/** POST /mounts/{id}/save. Without a body, or without `paths`, it saves all the unsaved files of the mount. */
export interface SaveRequest {
  paths?: string[];
  /** It replaces the default message. The service adds the co-authors below it. */
  message?: string;
}

/** POST /mounts/{id}/revert. */
export interface RevertRequest {
  /** The service does not change paths that have no unsaved changes. */
  paths: string[];
}

export interface RevertResponse {
  head: string | null;
  /** The number of files. A rename is one file. */
  reverted: number;
}

export interface SaveResponse {
  head: string | null;
  /** The number of files in the commit. A rename is one file. If it is 0, there is no commit. */
  saved: number;
  /** The new commit on the branch, or null. */
  commit: string | null;
}

// --- history (docs/design/history.md) -----------------------------------------

export type HistoryChange = 'added' | 'changed' | 'deleted' | 'renamed';

export interface FileVersionInfo {
  commit: string;
  author: string;
  /** An ISO time. */
  at: string;
  /** The first line of the commit message. */
  message: string;
  change: HistoryChange;
  /** The path in this commit. The file can have a different name now. */
  path: string;
  /** Null for a deletion. */
  sha: string | null;
  size: number | null;
}

/** GET /mounts/{id}/history?path=. The newest version is first. */
export interface FileHistoryResponse {
  /** The file in the working copy, or null if it is deleted. */
  current: { sha: string; size: number } | null;
  versions: FileVersionInfo[];
  /** There are older versions that are not in the answer. */
  more: boolean;
}

export interface DeletedFile {
  path: string;
  /** A commit that contains the file, for the restore. */
  commit: string;
  /** `unsaved`: only in the working copy. `force-push`: the new history of the branch does not have the file. */
  reason: 'unsaved' | 'saved' | 'force-push';
  author: string | null;
  at: string | null;
  sha: string;
  size: number | null;
}

/** GET /mounts/{id}/deleted. */
export interface DeletedResponse {
  files: DeletedFile[];
  more: boolean;
}

export interface SavedCommit {
  commit: string;
  author: string;
  at: string;
  message: string;
  /** The first files of the commit. `file_count` is the number of all the files. */
  files: { path: string; change: HistoryChange }[];
  file_count: number;
  /** False for the first commit of the repo, and for a commit without files. */
  can_undo: boolean;
}

/** GET /mounts/{id}/commits. The newest is first. */
export interface SavedCommitsResponse {
  commits: SavedCommit[];
}

export interface RestoreFile {
  path: string;
  commit: string;
  /** The path in the commit, if it is different. */
  from_path?: string;
}

/** POST /mounts/{id}/restore. */
export interface RestoreRequest {
  files: RestoreFile[];
}

/** POST /mounts/{id}/undo. */
export interface UndoRequest {
  commit: string;
}

/** The answer to a restore and to an undo. The changes are unsaved. */
export interface RestoreResponse {
  head: string | null;
  /** The number of changed files. */
  changed: number;
  /** Files that did not change, because of a later edit, the ignore list or a similar name. */
  kept: string[];
}

/** GET /vaults/{id}/heads, for the checks of automatic sync. */
export interface HeadsResponse {
  /** `unsaved` is the number of files. A rename is one file. */
  mounts: { id: number; head: string | null; unsaved: number }[];
}

export interface ErrorResponse {
  error: string;
  message?: string;
  /** For `conflict`: the mount paths where the expected sha is not correct. */
  paths?: string[];
  /** For `rate_limited`: in seconds. */
  retry_after?: number;
  /** For `upload_offset`: the position at which the next piece starts. */
  received?: number;
  /** For `protocol_version`: the side that must be updated. */
  outdated?: 'client' | 'service';
}

// --- federation -------------------------------------------------------------

/** GET /federation/v1/about (docs/design/federation.md). */
export interface FederationAbout {
  /** As in `jenny@jennys-server`. */
  name: string;
  /** Raw Ed25519, base64url. */
  public_key: string;
  version: 1;
}

/** POST /federation/v1/peer: a service uses a peer invite. The key in the request is also the key that signs it. */
export interface FederationPeerRequest {
  code: string;
  name: string;
  /** Scheme, host and port. */
  url: string;
  public_key: string;
}

/** The service that made the invite, as its `about` gave it. */
export interface FederationPeerAnswer {
  name: string;
  public_key: string;
}

/** GET /admin/peers. */
export interface PeerInfo {
  id: number;
  name: string;
  url: string;
  state: 'active' | 'ended';
  /** Content and session tokens go through the network without encryption. */
  plain_http: boolean;
  created_by: string | null;
  created_at: string;
  ended_at: string | null;
}

/** POST /admin/peers/invites. The service shows the code only in this answer. */
export interface PeerInviteInfo {
  id: number;
  code: string;
  url: string;
  name: string;
  expires_at: string;
}

/** GET /federation/v1/users, signed: an active user of the service that answers. */
export interface FederationUser {
  username: string;
  author_name: string;
  author_email: string;
}

export interface Recipient {
  /** The recipient that POST /shares accepts: a username here, or `username@server` at a peer. */
  address: string;
  author_name: string;
}

/** GET /users: the active users of this service, without the user who asks. */
export type UsersResponse = Recipient[];

/** GET /peers/users. */
export interface PeerUsersResponse {
  users: Recipient[];
  /** The names of the peers that did not answer. Their users are not in the list. */
  unreachable: string[];
}

/**
 * POST /federation/v1/offers, signed: a share for a user of the service that
 * receives the request.
 */
export interface FederationOffer {
  /** At the service that owns the share. */
  share_id: number;
  /** At the service that receives the request. */
  recipient: string;
  /** At the service that owns the share. */
  shared_by: string;
  folder_name: string;
  mode: ShareMode;
}

/**
 * POST /peers/{id}/assertion at the home service: proof of the user's identity
 * for one peer, valid for one use.
 */
export interface PeerAssertion {
  assertion: string;
  expires_at: string;
}

/** POST /federation/v1/session `{assertion, device_name}`: a session at the service that owns the share. */
export interface FederationSession {
  token: string;
  /** `jenny@jennys-server`. */
  username: string;
  /** The vault at that service that contains the user's remote mounts, for GET /vaults/{id}/heads. */
  vault_id: number | null;
}

/** GET /federation/v1/ping, signed. */
export interface FederationPing {
  /** The service that answers. */
  name: string;
  /** The service that asks, as the service that answers knows it. */
  peer: string;
}

// --- events ---------------------------------------------------------------

/**
 * The events that tell a device to sync (docs/design/working-copy.md, Events).
 * The first message is `{"token": "<session token>"}`, and the service answers
 * `{"event": "ready"}`. Events contain no content.
 */
export const EVENTS_PATH = '/events';

export type EventMessage = { event: 'ready' } | { event: 'changed'; mounts: { id: number; head: string | null }[] };

// --- live co-editing --------------------------------------------------------

export const LIVE_PATH = '/live';

/** The Y.Text of a live note in its Yjs document. */
export const LIVE_TEXT = 'content';

/** POST /mounts/{id}/live. */
export interface LiveRequest {
  path: string;
}

export interface LiveResponse {
  /** Opaque. It is the same for all the users who have access to the file. */
  id: string;
  mode: ShareMode;
}

// --- the admin page (docs/design/accounts.md, Admin page) -------------------
// SQLite gives booleans as 1 or 0.

/** GET /admin/users. */
export interface AdminUserInfo {
  id: number;
  username: string;
  author_name: string;
  author_email: string;
  is_admin: 0 | 1;
  state: 'active' | 'disabled';
  created_at: string;
  /** 0 if the account logs in only with setup links. */
  has_password: 0 | 1;
  /** A user of a peer service (federation). */
  remote: 0 | 1;
}

/** GET /admin/invites. */
export interface AdminInviteInfo {
  id: number;
  label: string | null;
  created_by: string;
  created_at: string;
  expires_at: string;
  /** Null if the invite is not used, or if that account is deleted. */
  used_by: string | null;
  used_at: string | null;
}

/** GET /admin/setup-links. */
export interface AdminSetupLinkInfo {
  id: number;
  username: string;
  vault: string | null;
  created_by: string | null;
  created_at: string;
  expires_at: string;
  used_at: string | null;
  used_device: string | null;
}

/** GET /admin/sessions: all the sessions that are not expired. */
export interface AdminSessionInfo {
  id: number;
  username: string;
  device_name: string;
  /** Null for a client that does not send its version, for example the admin page. */
  client_version: string | null;
  created_at: string;
  last_used_at: string;
  expires_at: string;
  current: boolean;
}

export interface ServiceConnections {
  live: { documents: number; sockets: number };
  events: { sockets: number };
}

/** GET /admin/status. */
export interface AdminStatus {
  service: {
    name: string;
    url: string;
    schema_version: number;
    node: string;
    started_at: string;
    memory: {
      rss: number;
      heap_used: number;
      heap_total: number;
      /** From the cgroup. Null outside a container or without a limit. */
      container: { limit: number | null; current: number | null };
    };
    /** Null where the live server and the event server do not run, for example in tests. */
    connections: ServiceConnections | null;
    /** Null when snapshots are off. */
    snapshot: { every_ms: number; at: string | null; bytes: number | null } | null;
    autosave_hour: number | null;
  };
  repos: {
    id: number;
    url: string;
    branch: string;
    state: RepoState;
    state_detail: string | null;
    size_bytes: number | null;
    size_alert_step: number;
    autosave: AutosaveMode;
    autosave_idle_minutes: number;
    last_fetch_at: string | null;
    autosave_failed_at: string | null;
    /** Null if the service did not read the clone. */
    unsaved: number | null;
  }[];
}

/** One entry of GET /admin/audit. The newest entry is first. */
export interface AuditEntry {
  id: number;
  at: string;
  /** Null if no user was logged in, for example for an incorrect login. */
  actor: string | null;
  /** For example `account.created` or `repo.disconnected`. */
  action: string;
  /** A username, the name of a vault, or the URL of a repo. */
  target: string | null;
  detail: string | null;
}

export interface AdminVaultInfo {
  id: number;
  user_id: number;
  username: string;
  remote: 0 | 1;
  name: string;
  /** Its repo and its shared folders. */
  mounts: number;
  repo_id: number | null;
  repo: string | null;
  shared_folders: number;
}

export interface AdminShareInfo {
  id: number;
  repo: string;
  path: string;
  shared_by: string;
  recipient: string;
  mode: ShareMode;
  state: ShareState;
  created_at: string;
  accepted_at: string | null;
  revoked_at: string | null;
}

export interface AdminSnapshotInfo extends SnapshotInfo {
  username: string;
}

/** GET /admin/snapshots. */
export interface AdminSnapshots {
  /** The newest is first. */
  pages: AdminSnapshotInfo[];
  /** The bytes of each user that count in the quota, also of unfinished pages. The largest number is first. */
  usage: { username: string; bytes: number }[];
}

/** GET /admin/overview. It contains no note content and no credentials. */
export interface AdminOverview {
  vaults: AdminVaultInfo[];
  repos: Omit<RepoInfo, 'public_key'>[];
  shares: AdminShareInfo[];
}
