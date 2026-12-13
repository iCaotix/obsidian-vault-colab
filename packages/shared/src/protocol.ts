// The JSON structures that the plugin and the service send to each other
// (design doc: Service API). Field names are in snake_case in the JSON.

/**
 * Defaults. A service gives the limits that it uses in `MeResponse.limits`.
 * There, the maximum file size is a setting (VAULT_COLAB_MAX_FILE_MB).
 */
export const LIMITS = {
  /** The plugin skips files above this size, and the service rejects them. */
  maxFileBytes: 25 * 1024 * 1024,
  /** Changes for each commit request. The plugin divides larger change sets. */
  maxChangesPerCommit: 50,
  /** Inline content, in base64, for each commit request. */
  maxCommitBytes: 8 * 1024 * 1024,
  /**
   * The largest file that a commit request contains inline. The plugin uploads
   * a larger file first, as raw bytes (POST /mounts/{id}/blobs/{sha}). The
   * change then identifies the file by its sha. Thus the service streams the
   * file to disk and does not hold it in memory.
   */
  maxInlineBytes: 1024 * 1024,
  /**
   * The plugin uploads and downloads a larger file in pieces of this size. On
   * phones and tablets, Obsidian's requestUrl uses all the memory at a size
   * between 16 and 50 MiB in one request (docs/large-files-plan.md).
   */
  pieceBytes: 4 * 1024 * 1024,
} as const;

/** The limits that a service uses, as GET /me gives them. */
export interface ServiceLimits {
  max_file_bytes: number;
  max_commit_bytes: number;
  max_inline_bytes: number;
  max_piece_bytes: number;
  max_changes_per_commit: number;
}

/** The limits that the sync engine uses. */
export interface SyncLimits {
  maxFileBytes: number;
  maxCommitBytes: number;
  maxInlineBytes: number;
  pieceBytes: number;
  maxChangesPerCommit: number;
}

/** The limits from a service, with the field names of the sync engine. */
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

/** One logged-in device of the caller (design doc: sessions). */
export interface SessionInfo {
  id: number;
  device_name: string;
  created_at: string;
  last_used_at: string;
  expires_at: string;
  /** The session that makes this request. */
  current: boolean;
}

export interface InviteResponse {
  id: string;
  /** The secret token. The service shows it only one time. */
  token: string;
  expires_at: string;
}

// --- setup links ------------------------------------------------------------

/**
 * The Obsidian link action of a setup link (design doc: Accounts, setup links):
 * `obsidian://vault-colab-setup?service=<url>&code=<code>`. The plugin
 * registers the action. When the user opens the link, the device logs in.
 */
export const SETUP_ACTION = 'vault-colab-setup';

/**
 * The plugin version that a device sends with each request. The service keeps
 * it for each session, for the admin's status page.
 */
export const CLIENT_VERSION_HEADER = 'x-vault-colab-version';

/** A setup link. It contains the address of the service and the one-time code that logs one device in. */
export function setupLink(serviceUrl: string, code: string): string {
  return `obsidian://${SETUP_ACTION}?service=${encodeURIComponent(serviceUrl)}&code=${encodeURIComponent(code)}`;
}

/**
 * The contents of a pasted setup link: the full link, or only the code. If it
 * is only the code, the service address comes from a different source. Null for
 * text that is not one of these.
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

/** POST /setup: exchange a setup code for a session on this device. */
export interface SetupRequest {
  code: string;
  device_name: string;
}

export interface SetupResponse extends LoginResponse {
  /** The vault for which the admin made the link. The device uses it and does not ask. */
  vault_id: number | null;
}

/** POST /setup-links: a setup link for one more device of the same user. It is valid for 15 minutes. */
export interface OwnSetupLinkRequest {
  /** The vault that the device uses. Null if the device must ask. */
  vault_id: number | null;
}

/**
 * A new setup link, in the admin page or in the plugin's Add a device. This is
 * the only time that the service shows the code.
 */
export interface SetupLinkInfo {
  id: number;
  code: string;
  link: string;
  /** The link as a QR code: `size` modules on each side, and an SVG path of the dark modules. */
  qr: { size: number; path: string };
  username: string;
  author_name: string;
  /** The vault that the link gives to the device. Null if the device must ask. */
  vault: string | null;
  /** The address at which the device connects to the service. */
  service_url: string;
  expires_at: string;
}

// --- vaults, repos, shares, mounts -----------------------------------------

export interface MountInfo {
  id: number;
  kind: MountKind;
  /** Top-level folder name of a share mount. Null for the root mount. */
  name: string | null;
  mode: ShareMode;
  /** Share mounts: the username of the owner who offered the share. */
  shared_by: string | null;
  /** Root mounts: the repo id. It is always null for share mounts, because the recipient must not know their repo. */
  repo_id: number | null;
  /** Share mounts: the share of the mount. The plugin uses it to offer a share only to vaults that do not have it. */
  share_id?: number | null;
  state: RepoState | ShareState;
  /**
   * Remote mounts (federation): a share from a user of a peer service. Its
   * files are at that service, in the mount `remote_mount_id`. The device gets
   * access to them with a session from POST /peers/{service.id}/assertion.
   */
  service?: PeerService;
  remote_mount_id?: number;
  /**
   * Remote mounts: the offer of the mount. The plugin uses it to offer the
   * share only to vaults that do not have it.
   */
  offer_id?: number;
}

/** A peer service, as a user of this service sees it: its id here, its name, and its address. */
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
  /**
   * The reason for the state of the repo, or a note, for example about a
   * history that changed. Null if there is nothing to tell.
   */
  state_detail: string | null;
  size_bytes: number | null;
  /** The plugin warns the owners each time that size_bytes becomes larger than the next multiple of this value. */
  size_alert_step: number;
  /**
   * When the service saves unsaved changes automatically: each night at the
   * hour that the service uses, after `autosave_idle_minutes` without a change,
   * or never.
   */
  autosave: AutosaveMode;
  autosave_idle_minutes: number;
  /** Repo paths that the working copy does not accept from any user, in the syntax of a device's ignore list. */
  ignore: string;
  owners: string[];
}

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
  /** Shares from users of peer services. */
  remote_offers: RemoteOfferInfo[];
  limits: ServiceLimits;
}

// --- sync -----------------------------------------------------------------

export interface TreeFile {
  /** The path relative to the mount. */
  path: string;
  sha: string;
  size: number;
}

export interface TreeResponse {
  /** The commit of the working copy. Null while the repo has no files. */
  head: string | null;
  files: TreeFile[];
  /**
   * The mount paths that are different between the working copy and the branch:
   * synced but not saved (design doc: Working copy and Save).
   */
  unsaved: string[];
  /**
   * The part of the repo's ignore list that applies to this mount, as mount
   * paths. A device does not sync these paths, because the service discards
   * changes to them.
   */
  ignore: string;
}

/**
 * One change in a commit request. `sha` is the blob that the client expects to
 * replace. New content comes in one of two fields, but not in the two fields
 * together. `content` is the content in base64. `blob` is the sha of a file
 * that this user uploaded to the repo less than one hour ago (POST
 * /mounts/{id}/blobs/{sha}). A rename has new content only if the content
 * changed.
 */
export type ChangeOp =
  | { op: 'create'; path: string; content?: string; blob?: string }
  | { op: 'update'; path: string; sha: string; content?: string; blob?: string }
  | { op: 'delete'; path: string; sha: string }
  | { op: 'rename'; from_path: string; path: string; sha: string; content?: string; blob?: string };

/** The part of an upload that the service has now. The next piece starts at `received`. */
export interface PieceResponse {
  received: number;
}

/**
 * An uploaded file (POST /mounts/{id}/blobs/{sha}): its sha as a Git blob. A
 * change uses this sha to identify the file.
 */
export interface UploadResponse {
  sha: string;
  size: number;
}

export interface CommitRequest {
  changes: ChangeOp[];
}

export interface CommitResponse {
  /** The commit of the working copy after the changes. */
  head: string;
}

/** A user who changed an unsaved file after its last save. */
export interface UnsavedChanger {
  username: string;
  author_name: string;
  /**
   * The number of bytes of content that the user sent or typed. The user with
   * the most bytes is first, and is the author of the save.
   */
  bytes: number;
  changed_at: string;
}

/** One unsaved file: the difference between the working copy and the branch at this path. */
export interface UnsavedFile {
  /** The mount path. For a rename, the new path. */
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
  /** The sizes of the two blobs in bytes. With these, a device reads only the content that it can show. */
  old_size: number | null;
  new_size: number | null;
  changed_by: UnsavedChanger[];
}

/** GET /mounts/{id}/unsaved: the changes that a save of the mount commits (TODO: What the next Save commits). */
export interface UnsavedResponse {
  /** The commit of the working copy that contains these files. */
  head: string | null;
  files: UnsavedFile[];
}

/** POST /mounts/{id}/save. Without a body, or without `paths`, it saves all the unsaved files of the mount. */
export interface SaveRequest {
  /** The mount paths to save. The other paths stay unsaved. */
  paths?: string[];
  /**
   * The commit message. It replaces `<name>: saved N files via Vault Colab`.
   * The service adds the co-authors below it.
   */
  message?: string;
}

/** POST /mounts/{id}/revert: change these files back to the version on the branch, for all devices. */
export interface RevertRequest {
  /** The mount paths. The service does not change paths that have no unsaved changes. */
  paths: string[];
}

export interface RevertResponse {
  /** The commit of the working copy after the revert. */
  head: string | null;
  /** The number of reverted files. 0 if there were no unsaved files. */
  reverted: number;
}

/** POST /mounts/{id}/save: commit the unsaved changes of the mount to the branch. */
export interface SaveResponse {
  /** The commit of the working copy after the save. */
  head: string | null;
  /** The number of files in the commit. 0 if there were no unsaved files. Then there is no commit. */
  saved: number;
  /** The new commit on the branch, or null. */
  commit: string | null;
}

/** GET /vaults/{id}/heads: the data that the plugin's automatic sync examines between syncs. */
export interface HeadsResponse {
  mounts: { id: number; head: string | null; unsaved: number }[];
}

export interface ErrorResponse {
  error: string;
  message?: string;
  /** For `conflict`: the mount paths where the expected sha is no longer correct. */
  paths?: string[];
  /** For `rate_limited` (429): the number of seconds before the service accepts the next request. */
  retry_after?: number;
  /** For `upload_offset`: the position at which the next piece of the upload starts. */
  received?: number;
}

// --- federation -------------------------------------------------------------

/**
 * GET /federation/v1/about: the identity of a service, for a service that will
 * peer with it (design doc: Federation).
 */
export interface FederationAbout {
  /** The name that peers use for it, as in `jenny@jennys-server`. */
  name: string;
  /** Its raw Ed25519 public key, base64url. */
  public_key: string;
  version: 1;
}

/** POST /federation/v1/peer: a service uses a peer invite. The key in the request is also the key that signs it. */
export interface FederationPeerRequest {
  code: string;
  name: string;
  /** The address at which the other service connects to it: scheme, host and port. */
  url: string;
  public_key: string;
}

/** The answer to FederationPeerRequest: the service that made the invite, as its `about` gave it. */
export interface FederationPeerAnswer {
  name: string;
  public_key: string;
}

/** A peer, in GET /admin/peers. */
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

/**
 * POST /admin/peers/invites: the data that the other admin enters. This is the
 * only time that the service shows the code.
 */
export interface PeerInviteInfo {
  id: number;
  code: string;
  /** The URL of this service, for the other admin. */
  url: string;
  name: string;
  expires_at: string;
}

/** GET /federation/v1/users, signed: one of the active users of the service that answers. */
export interface FederationUser {
  username: string;
  author_name: string;
  author_email: string;
}

/** A person with whom you can share a folder, as the share dialog suggests them. */
export interface Recipient {
  /** The recipient that POST /shares accepts: a username here, or `username@server` at a peer. */
  address: string;
  author_name: string;
}

/** GET /users: the active users of this service, without the user who asks. The share dialog suggests them. */
export type UsersResponse = Recipient[];

/** GET /peers/users: the users of all the peers. The share dialog suggests them. */
export interface PeerUsersResponse {
  users: Recipient[];
  /** The peers that did not answer. Their users are not in the list. */
  unreachable: string[];
}

/**
 * POST /federation/v1/offers: a share for a user of the service that receives
 * the request. The service that owns the share signs it.
 */
export interface FederationOffer {
  /** The id of the share at the service that owns it. */
  share_id: number;
  /** The username of the recipient at the service that receives the request. */
  recipient: string;
  /** The username of the owner at the service that owns the share. */
  shared_by: string;
  folder_name: string;
  mode: ShareMode;
}

/**
 * POST /peers/{id}/assertion at the home service: proof of the user's identity
 * for one peer. It is valid for one minute and for one use.
 */
export interface PeerAssertion {
  assertion: string;
  expires_at: string;
}

/** POST /federation/v1/session `{assertion, device_name}`: a session at the service that owns the share. */
export interface FederationSession {
  token: string;
  /** `jenny@jennys-server`: the remote user of the session. */
  username: string;
  /** The vault at that service that contains the user's remote mounts, for GET /vaults/{id}/heads. */
  vault_id: number | null;
}

/** GET /federation/v1/ping, signed: it shows that a peering operates, as the two sides see it. */
export interface FederationPing {
  /** The name of the service that answers. */
  name: string;
  /** The name of the service that asks, as the service that answers knows it. */
  peer: string;
}

// --- events ---------------------------------------------------------------

/**
 * WebSocket path of the events that tell a device to sync (design doc: Events).
 * The first message is `{"token": "<session token>"}`. The service answers
 * `{"event": "ready"}`. After that, it sends `changed` each time the working
 * copy of a mount changes. Events contain no content.
 */
export const EVENTS_PATH = '/events';

export type EventMessage =
  | { event: 'ready' }
  /** The working copies of these mounts are now at `head`. Sync them. */
  | { event: 'changed'; mounts: { id: number; head: string | null }[] };

// --- live co-editing --------------------------------------------------------

/** WebSocket path of the live documents, on the same port as the service. */
export const LIVE_PATH = '/live';

/** Name of the Y.Text that contains the text of a live note in its Yjs document. */
export const LIVE_TEXT = 'content';

/** POST /mounts/{id}/live: the live document of one Markdown note in the mount. */
export interface LiveRequest {
  /** Mount path of the note. */
  path: string;
}

export interface LiveResponse {
  /** Opaque document id. It is the same for all the users who have access to the file. */
  id: string;
  /** `ro`: the connection is read-only, and the editor must also be read-only. */
  mode: ShareMode;
}

// --- the admin page (design doc: Accounts, admin page) ----------------------
// The answers for the admin page, as the service sends them and admin/*.js
// reads them. SQLite gives booleans as 1 or 0.

/** GET /admin/users: all the accounts, without hashes. */
export interface AdminUserInfo {
  id: number;
  username: string;
  author_name: string;
  author_email: string;
  is_admin: 0 | 1;
  state: 'active' | 'disabled';
  created_at: string;
  /** 1 if the account has a password. 0 if it logs in only with setup links. */
  has_password: 0 | 1;
  /** A user of a peer service (federation). */
  remote: 0 | 1;
}

/** GET /admin/invites: invites without their tokens. */
export interface AdminInviteInfo {
  id: number;
  label: string | null;
  created_by: string;
  created_at: string;
  expires_at: string;
  /** The user who registered with it. Null if the invite is not used, or if that account is deleted. */
  used_by: string | null;
  used_at: string | null;
}

/** GET /admin/setup-links: setup links without their codes. */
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
  /** The last plugin version that the device sent. Null for the admin page and for older devices. */
  client_version: string | null;
  created_at: string;
  last_used_at: string;
  expires_at: string;
  /** The session that makes this request. */
  current: boolean;
}

/** The connections of the live server and the event server, for the status page. */
export interface ServiceConnections {
  live: { documents: number; sockets: number };
  events: { sockets: number };
}

/** GET /admin/status: the status of the service and the condition of each repo. */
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
      /** The memory limit of the container and its memory use. Null outside a container or without a limit. */
      container: { limit: number | null; current: number | null };
    };
    /** Null where the live server and the event server do not run, for example in tests. */
    connections: ServiceConnections | null;
    /** The last database snapshot. Null when snapshots are off. */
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
  /**
   * The username of the person who did the action. Null if no user was logged
   * in, for example for an incorrect login.
   */
  actor: string | null;
  /** The action, for example `account.created` or `repo.disconnected`. */
  action: string;
  /** The object of the action: a username, the name of a vault, or the URL of a repo. */
  target: string | null;
  detail: string | null;
}

/** A vault in GET /admin/overview. */
export interface AdminVaultInfo {
  id: number;
  user_id: number;
  username: string;
  remote: 0 | 1;
  name: string;
  /** The number of mounts: its repo and its shared folders. */
  mounts: number;
  repo_id: number | null;
  repo: string | null;
  shared_folders: number;
}

/** A share in GET /admin/overview. */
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

/** GET /admin/overview: vaults, repos and shares. It contains no note content and no credentials. */
export interface AdminOverview {
  vaults: AdminVaultInfo[];
  repos: Omit<RepoInfo, 'public_key'>[];
  shares: AdminShareInfo[];
}
