import type { AutosaveMode, RepoState, ShareMode, ShareState } from '@vault-collab/shared';

// The rows of the database tables (docs/design/data-model.md).

export interface UserRow {
  id: number;
  username: string;
  password_hash: string;
  author_name: string;
  author_email: string;
  is_admin: number;
  state: 'active' | 'disabled';
  /** Federation: the peer of a remote user. Null for the users of this service. */
  peer_id: number | null;
}

export interface InviteRow {
  id: number;
  token_hash: string;
  created_by: number;
  created_at: string;
  expires_at: string;
  used_by: number | null;
  used_at: string | null;
  label: string | null;
}

export interface SetupCodeRow {
  id: number;
  code_hash: string;
  user_id: number;
  vault_id: number | null;
  created_by: number | null;
  created_at: string;
  expires_at: string;
  used_at: string | null;
  used_device: string | null;
}

/** docs/design/web-pages.md. */
export interface SnapshotRow {
  id: string;
  user_id: number;
  size_bytes: number;
  received_bytes: number;
  created_at: string;
  /** Null for never. */
  expires_at: string | null;
  updated_at: string | null;
  /** For an update in progress: the id of the page that it updates. */
  replaces: string | null;
  /** Null before the first piece. */
  received_at: string | null;
  /** Null for an update in progress, and for a page without a key here. */
  share_enc: Uint8Array | null;
  vault_id: number | null;
}

export interface VaultRow {
  id: number;
  user_id: number;
  name: string;
}

export interface MountRow {
  id: number;
  vault_id: number;
  kind: 'root' | 'share' | 'remote';
  repo_id: number | null;
  share_id: number | null;
  /** Remote mounts: their offer, and the mount at the service that owns the share. */
  offer_id: number | null;
  remote_mount_id: number | null;
  name: string | null;
}

export interface RepoRow {
  id: number;
  url: string;
  branch: string;
  auth_kind: 'ssh' | 'https' | 'none';
  secret_enc: Uint8Array | null;
  public_key: string | null;
  host_key: string | null;
  known_head: string | null;
  size_bytes: number | null;
  size_alert_step: number;
  state: RepoState;
  state_detail: string | null;
  autosave: AutosaveMode;
  autosave_idle_minutes: number;
  ignore: string;
}

export interface ShareRow {
  id: number;
  repo_id: number;
  path: string;
  created_by: number;
  recipient_id: number;
  mode: ShareMode;
  state: ShareState;
}

export interface PeerRow {
  id: number;
  name: string;
  url: string;
  public_key: string;
  state: 'active' | 'ended';
  created_by: number | null;
  created_at: string;
  ended_at: string | null;
}

export interface PeerInviteRow {
  id: number;
  code_hash: string;
  created_by: number;
  created_at: string;
  expires_at: string;
  used_at: string | null;
  peer_id: number | null;
}

/** A share that a user of a peer offered to a user here (federation). */
export interface OfferRow {
  id: number;
  peer_id: number;
  remote_share_id: number;
  recipient_id: number;
  shared_by: string;
  folder_name: string;
  mode: ShareMode;
  state: 'offered' | 'active' | 'revoked';
}
