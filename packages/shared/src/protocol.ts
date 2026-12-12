// JSON shapes exchanged between the plugin and the service (design doc:
// Service API). Field names are snake_case on the wire.

/**
 * Defaults. A service reports the limits it runs with in `MeResponse.limits`;
 * the maximum file size is a setting there (VAULT_COLAB_MAX_FILE_MB).
 */
export const LIMITS = {
  /** Files above this size are skipped by the plugin and refused by the service. */
  maxFileBytes: 25 * 1024 * 1024,
  /** Changes per commit request; the plugin splits larger change sets. */
  maxChangesPerCommit: 50,
  /** Content sent inline, as base64, per commit request. */
  maxCommitBytes: 8 * 1024 * 1024,
  /**
   * The largest file sent inline in a commit request. A larger one is uploaded
   * first, raw (POST /mounts/{id}/blobs/{sha}), and the change names it by its sha,
   * so the service streams it to disk instead of holding it in memory.
   */
  maxInlineBytes: 1024 * 1024,
  /**
   * A larger file is uploaded, and downloaded, in pieces of this size: on
   * phones and tablets, Obsidian's requestUrl runs out of memory somewhere
   * between 16 and 50 MiB in one request (docs/large-files-plan.md).
   */
  pieceBytes: 4 * 1024 * 1024,
} as const;

/** The limits a service runs with, as it reports them in GET /me. */
export interface ServiceLimits {
  max_file_bytes: number;
  max_commit_bytes: number;
  max_inline_bytes: number;
  max_piece_bytes: number;
  max_changes_per_commit: number;
}

/** The limits the sync engine works with. */
export interface SyncLimits {
  maxFileBytes: number;
  maxCommitBytes: number;
  maxInlineBytes: number;
  pieceBytes: number;
  maxChangesPerCommit: number;
}

/** A service's reported limits, as the sync engine names them. */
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
  /** The session making this request. */
  current: boolean;
}

export interface InviteResponse {
  id: string;
  /** The secret token; shown once. */
  token: string;
  expires_at: string;
}

// --- setup links ------------------------------------------------------------

/**
 * The Obsidian link action of a setup link (design doc: Accounts, setup
 * links): `obsidian://vault-colab-setup?service=<url>&code=<code>`. The plugin
 * registers it; opening the link logs the device in.
 */
export const SETUP_ACTION = 'vault-colab-setup';

/** The plugin version a device sends with every request, kept per session for the admin's status page. */
export const CLIENT_VERSION_HEADER = 'x-vault-colab-version';

/** A setup link: where the service is, and the one-time code that logs one device in. */
export function setupLink(serviceUrl: string, code: string): string {
  return `obsidian://${SETUP_ACTION}?service=${encodeURIComponent(serviceUrl)}&code=${encodeURIComponent(code)}`;
}

/**
 * What a pasted setup link holds: the whole link, or the code alone, whose
 * service then comes from elsewhere. Null for text that is neither.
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

/** POST /setup: trade a setup code for a session on this device. */
export interface SetupRequest {
  code: string;
  device_name: string;
}

export interface SetupResponse extends LoginResponse {
  /** The vault the admin made the link for: the device takes it without asking. */
  vault_id: number | null;
}

/** POST /setup-links: a setup link for another device of the caller's own, for 15 minutes. */
export interface OwnSetupLinkRequest {
  /** The vault the device takes; null to let it choose. */
  vault_id: number | null;
}

/** A new setup link, in the admin page or the plugin's Add a device. The code is shown only here. */
export interface SetupLinkInfo {
  id: number;
  code: string;
  link: string;
  /** The link as a QR code: `size` modules a side, and an SVG path of the dark ones. */
  qr: { size: number; path: string };
  username: string;
  author_name: string;
  /** The vault the link takes the device to, or null to let the device choose. */
  vault: string | null;
  /** Where the device reaches the service. */
  service_url: string;
  expires_at: string;
}

// --- vaults, repos, shares, mounts -----------------------------------------

export interface MountInfo {
  id: number;
  kind: MountKind;
  /** Top-level folder name of a share mount; null for the root mount. */
  name: string | null;
  mode: ShareMode;
  /** Share mounts: the username of the owner who offered it. */
  shared_by: string | null;
  /** Root mounts: the repo id. Never set for share mounts, whose repo the recipient may not know. */
  repo_id: number | null;
  /** Share mounts: the share it mounts, so the plugin offers a share only to vaults that lack it. */
  share_id?: number | null;
  state: RepoState | ShareState;
  /**
   * Remote mounts (federation): a share from a user of a peer service. Its
   * files are at that service, in the mount `remote_mount_id` there, reached
   * with a session from POST /peers/{service.id}/assertion.
   */
  service?: PeerService;
  remote_mount_id?: number;
  /** Remote mounts: the offer it mounts, so the plugin offers it only to vaults that lack it. */
  offer_id?: number;
}

/** A peer service, as a user of this one meets it: its id here, its name, and where to reach it. */
export interface PeerService {
  id: number;
  name: string;
  url: string;
}

/**
 * A share offered by a user of a peer service (federation). Its id is the
 * offer's, not a share's: it is added with POST /offers/{id}/mounts and left
 * with DELETE /offers/{id}.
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
  /** `none` only exists for local test remotes. */
  auth_kind: 'ssh' | 'https' | 'none';
  public_key: string | null;
  state: RepoState;
  /** Why the repo is in its state, or a note such as a rewritten history; null when there is nothing to say. */
  state_detail: string | null;
  size_bytes: number | null;
  /** The plugin warns owners each time size_bytes passes another multiple of this. */
  size_alert_step: number;
  /**
   * When unsaved changes are saved by themselves: every night at the
   * service's hour, once nobody changed anything for `autosave_idle_minutes`,
   * or never.
   */
  autosave: AutosaveMode;
  autosave_idle_minutes: number;
  /** Repo paths the working copy never takes from anyone, in the syntax of a device's ignore list. */
  ignore: string;
  owners: string[];
}

export type AutosaveMode = 'night' | 'idle' | 'off';

/** A share as its repo's owners see it. */
export interface OwnedShareInfo {
  id: number;
  repo_id: number;
  path: string;
  recipient: string;
  mode: ShareMode;
  state: ShareState;
}

/** A share as its recipient sees it: no repo, no full path. */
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
  /** Path relative to the mount. */
  path: string;
  sha: string;
  size: number;
}

export interface TreeResponse {
  /** The working copy's commit; null while the repo has no files at all. */
  head: string | null;
  files: TreeFile[];
  /**
   * Mount paths that differ between the working copy and the branch: synced
   * but not saved (design doc: Working copy and Save).
   */
  unsaved: string[];
  /**
   * The repo's ignore list as it applies to this mount, for mount paths: a
   * device leaves these out of sync, since the service drops changes to them.
   */
  ignore: string;
}

/**
 * One change in a commit request. `sha` is the blob the client expects to
 * replace. New content comes as exactly one of `content`, base64, or `blob`,
 * the sha of a file this user uploaded to the repo (POST /mounts/{id}/blobs/{sha})
 * within the last hour. A rename carries new content only when it changed.
 */
export type ChangeOp =
  | { op: 'create'; path: string; content?: string; blob?: string }
  | { op: 'update'; path: string; sha: string; content?: string; blob?: string }
  | { op: 'delete'; path: string; sha: string }
  | { op: 'rename'; from_path: string; path: string; sha: string; content?: string; blob?: string };

/** A piece of an upload the service holds now; the next one starts at `received`. */
export interface PieceResponse {
  received: number;
}

/** An uploaded file (POST /mounts/{id}/blobs/{sha}): its sha as a Git blob, for a change to name. */
export interface UploadResponse {
  sha: string;
  size: number;
}

export interface CommitRequest {
  changes: ChangeOp[];
}

export interface CommitResponse {
  /** The working copy's commit after the changes. */
  head: string;
}

/** Someone who changed an unsaved file since it was last saved. */
export interface UnsavedChanger {
  username: string;
  author_name: string;
  /** Bytes of content they sent or typed: who changed most comes first, and authors the save. */
  bytes: number;
  changed_at: string;
}

/** One unsaved file: how the working copy differs from the branch at this path. */
export interface UnsavedFile {
  /** Mount path; for a rename, the new one. */
  path: string;
  /**
   * A rename is one entry when Git finds it by content and both paths are in
   * the mount; a save or revert of either path takes both.
   */
  change: 'added' | 'changed' | 'deleted' | 'renamed';
  /** For a rename: the mount path it had on the branch. */
  old_path?: string;
  /** The branch's blob, null for an added file; a blob read of the mount takes it. */
  old_sha: string | null;
  /** The working copy's blob, null for a deleted file. */
  new_sha: string | null;
  /** The two blobs' sizes in bytes, so that a device reads only what it can show. */
  old_size: number | null;
  new_size: number | null;
  changed_by: UnsavedChanger[];
}

/** GET /mounts/{id}/unsaved: what a save of the mount would commit (TODO: What the next Save commits). */
export interface UnsavedResponse {
  /** The working copy's commit these files are from. */
  head: string | null;
  files: UnsavedFile[];
}

/** POST /mounts/{id}/save. With no body, or no `paths`, every unsaved file of the mount. */
export interface SaveRequest {
  /** Mount paths to save; the others stay unsaved. */
  paths?: string[];
  /** The commit message, instead of `<name>: saved N files via Vault Colab`; co-authors are added below it. */
  message?: string;
}

/** POST /mounts/{id}/revert: put these files back as they are on the branch, for every device. */
export interface RevertRequest {
  /** Mount paths; ones that are not unsaved are left alone. */
  paths: string[];
}

export interface RevertResponse {
  /** The working copy's commit afterwards. */
  head: string | null;
  /** Files put back; 0 when none was unsaved. */
  reverted: number;
}

/** POST /mounts/{id}/save: the mount's unsaved changes, committed to the branch. */
export interface SaveResponse {
  /** The working copy's commit afterwards. */
  head: string | null;
  /** Files the commit saved; 0 when nothing was unsaved, and then there is no commit. */
  saved: number;
  /** The new commit on the branch, or null. */
  commit: string | null;
}

/** GET /vaults/{id}/heads: what the plugin's automatic sync checks between syncs. */
export interface HeadsResponse {
  mounts: { id: number; head: string | null; unsaved: number }[];
}

export interface ErrorResponse {
  error: string;
  message?: string;
  /** For `conflict`: the mount paths whose expected sha no longer matched. */
  paths?: string[];
  /** For `rate_limited` (429): seconds until the next request is accepted. */
  retry_after?: number;
  /** For `upload_offset`: where the next piece of the upload starts. */
  received?: number;
}

// --- federation -------------------------------------------------------------

/** GET /federation/v1/about: who a service is, for one about to peer with it (design doc: Federation). */
export interface FederationAbout {
  /** The name peers know it by, as in `jenny@jennys-server`. */
  name: string;
  /** Its raw Ed25519 public key, base64url. */
  public_key: string;
  version: 1;
}

/** POST /federation/v1/peer: a service redeeming a peer invite, signed with the key it gives. */
export interface FederationPeerRequest {
  code: string;
  name: string;
  /** Where the inviting service reaches it: scheme, host and port. */
  url: string;
  public_key: string;
}

/** The answer to FederationPeerRequest: the inviting service, as its `about` gave it. */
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
  /** Content and session tokens cross the network unencrypted. */
  plain_http: boolean;
  created_by: string | null;
  created_at: string;
  ended_at: string | null;
}

/** POST /admin/peers/invites: what the other admin enters. The code is shown only here. */
export interface PeerInviteInfo {
  id: number;
  code: string;
  /** This service's URL, for the other admin. */
  url: string;
  name: string;
  expires_at: string;
}

/** GET /federation/v1/users, signed: one of the answering service's own active users. */
export interface FederationUser {
  username: string;
  author_name: string;
  author_email: string;
}

/** Someone a folder can be shared with, as the share dialog suggests them. */
export interface Recipient {
  /** What POST /shares takes as the recipient: a username here, or `username@server` at a peer. */
  address: string;
  author_name: string;
}

/** GET /users: this service's own active users but the one who asks, for the share dialog's suggestions. */
export type UsersResponse = Recipient[];

/** GET /peers/users: the users of every peer, for the share dialog's suggestions. */
export interface PeerUsersResponse {
  users: Recipient[];
  /** Peers that did not answer; their users are missing. */
  unreachable: string[];
}

/** POST /federation/v1/offers, signed by the owning service: a share for one of the receiving service's users. */
export interface FederationOffer {
  /** The share's id at the owning service. */
  share_id: number;
  /** The recipient's username at the receiving service. */
  recipient: string;
  /** The owner's username at the owning service. */
  shared_by: string;
  folder_name: string;
  mode: ShareMode;
}

/** POST /peers/{id}/assertion at home: proof of who the user is, for one peer, good for a minute and once. */
export interface PeerAssertion {
  assertion: string;
  expires_at: string;
}

/** POST /federation/v1/session `{assertion, device_name}`: a session at the owning service. */
export interface FederationSession {
  token: string;
  /** `jenny@jennys-server`: the remote user the session is of. */
  username: string;
  /** The vault the user's remote mounts are in there, for GET /vaults/{id}/heads. */
  vault_id: number | null;
}

/** GET /federation/v1/ping, signed: that a peering works, seen from both sides. */
export interface FederationPing {
  /** The answering service's name. */
  name: string;
  /** The asking service's name, as the answering one knows it. */
  peer: string;
}

// --- events ---------------------------------------------------------------

/**
 * WebSocket path of the events that tell a device to sync (design doc:
 * Events). The first message is `{"token": "<session token>"}`; the service
 * answers `{"event": "ready"}`, then `changed` whenever a mount's working copy
 * moved. Events carry no content.
 */
export const EVENTS_PATH = '/events';

export type EventMessage =
  | { event: 'ready' }
  /** These mounts' working copies moved to `head`: sync them. */
  | { event: 'changed'; mounts: { id: number; head: string | null }[] };

// --- live co-editing --------------------------------------------------------

/** WebSocket path of the live documents, on the service's own port. */
export const LIVE_PATH = '/live';

/** Name of the Y.Text that holds a live note's text in its Yjs document. */
export const LIVE_TEXT = 'content';

/** POST /mounts/{id}/live: the live document of one Markdown note in the mount. */
export interface LiveRequest {
  /** Mount path of the note. */
  path: string;
}

export interface LiveResponse {
  /** Opaque document id, the same for everyone who can reach the file. */
  id: string;
  /** `ro`: the connection is read-only, and the editor should be too. */
  mode: ShareMode;
}

// --- the admin page (design doc: Accounts, admin page) ----------------------
// Its answers, as the service sends them and admin/*.js reads them. SQLite's
// booleans arrive as 1 or 0.

/** GET /admin/users: every account, without hashes. */
export interface AdminUserInfo {
  id: number;
  username: string;
  author_name: string;
  author_email: string;
  is_admin: 0 | 1;
  state: 'active' | 'disabled';
  created_at: string;
  /** Whether the account has a password, or logs in with setup links only. */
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
  /** Who registered with it; null when unused, or when that account was deleted. */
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

/** GET /admin/sessions: every session that has not expired. */
export interface AdminSessionInfo {
  id: number;
  username: string;
  device_name: string;
  /** The plugin version the device last reported; null for the admin page and older devices. */
  client_version: string | null;
  created_at: string;
  last_used_at: string;
  expires_at: string;
  /** The session making this request. */
  current: boolean;
}

/** The live and event servers' connections, for the status page. */
export interface ServiceConnections {
  live: { documents: number; sockets: number };
  events: { sockets: number };
}

/** GET /admin/status: how the service runs, and each repo's health. */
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
      /** The container's limit and use; null outside a container or without a limit. */
      container: { limit: number | null; current: number | null };
    };
    /** Null where the live and event servers do not run, as in tests. */
    connections: ServiceConnections | null;
    /** The last database snapshot; null when snapshots are off. */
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
    /** Null when the clone could not be read. */
    unsaved: number | null;
  }[];
}

/** One entry of GET /admin/audit, newest first. */
export interface AuditEntry {
  id: number;
  at: string;
  /** Username of who did it; null for no one logged in, as a failed login. */
  actor: string | null;
  /** What happened, such as `account.created` or `repo.disconnected`. */
  action: string;
  /** What it happened to: a username, a vault's name, a repo's URL. */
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
  /** How many mounts it has: its repo, and shared folders. */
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

/** GET /admin/overview: vaults, repos and shares, never note content or credentials. */
export interface AdminOverview {
  vaults: AdminVaultInfo[];
  repos: Omit<RepoInfo, 'public_key'>[];
  shares: AdminShareInfo[];
}
