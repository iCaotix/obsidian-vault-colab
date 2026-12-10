import type { ShareMode, ShareState } from '@vault-colab/shared';

// Rows of the database's tables, as queries return them (design doc: Data
// model). The others still live beside their code: UserRow in session.ts,
// RepoRow in repos.ts, PeerRow in federation/sign.ts.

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

export interface ShareRow {
  id: number;
  repo_id: number;
  path: string;
  created_by: number;
  recipient_id: number;
  mode: ShareMode;
  state: ShareState;
}
