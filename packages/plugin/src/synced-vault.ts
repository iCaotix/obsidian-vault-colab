import type { VaultInfo } from '@vault-collab/shared';

// An Obsidian vault always syncs the same vault (docs/design/accounts.md,
// Vaults). If a different vault syncs into the same folder, the notes of the
// first vault go to it. If the user then changes back to the first vault, the
// sync uses each missing note as a deletion, on all devices.

export interface SyncedVault {
  /** The public key of its service, which is the same at all addresses. Null until a service gives it. */
  service: string | null;
  /** The address of the service at the last sync. */
  url: string;
  username: string;
  /** Unique at its service, also after the vault is deleted. */
  id: number;
}

/** A service, as a login finds it. */
export interface ServiceAt {
  service: string | null;
  url: string;
}

/** A different service can have the same ids for other vaults. */
export function sameService(synced: SyncedVault, at: ServiceAt): boolean {
  return synced.service && at.service ? synced.service === at.service : synced.url === at.url;
}

/**
 * The only vault of the user that can sync here. Null if all vaults can, because
 * there was no sync or that vault is deleted.
 */
export function lockedVault(synced: SyncedVault | null, vaults: readonly VaultInfo[]): VaultInfo | null {
  return vaults.find((v) => v.id === synced?.id) ?? null;
}
