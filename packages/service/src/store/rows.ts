import type { AutosaveMode, RepoState, ShareMode, ShareState } from '@vault-colab/shared';

// Rows of the database's tables, as queries return them (design doc: Data
// model). Every row type is here; the queries are in the module of their
// table beside this one.

export interface UserRow {
  id: number;
  username: string;
  password_hash: string;
  author_name: string;
  author_email: string;
  is_admin: number;
  state: 'active' | 'disabled';
  /** Federation: the peer a remote user belongs to; null for this service's own users. */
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
  /** Remote mounts: their offer, and the mount at the owning service. */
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

/** A share offered by a peer's user to a user here (federation). */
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
