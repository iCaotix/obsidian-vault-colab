import type { VaultInfo } from '@vault-colab/shared';

// An Obsidian vault always syncs the same vault (design doc: Vaults). If a
// different vault syncs into the same folder, the notes of the first vault go
// to it. If the user then changes back to the first vault, the sync uses each
// missing note as a deletion, on all devices. To prevent this, the first sync
// records the vault. A login and the selection of a vault use this code to make
// sure that the vault is correct.

/** The vault that this Obsidian vault synced. */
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

/** True for the same service at a different address. A different service can have the same ids for other vaults. */
export function sameService(synced: SyncedVault, at: ServiceAt): boolean {
  return synced.service && at.service ? synced.service === at.service : synced.url === at.url;
}

/**
 * The only vault of the user that can sync here. Null if all vaults can,
 * because there was no sync or that vault is deleted.
 */
export function lockedVault(synced: SyncedVault | null, vaults: readonly VaultInfo[]): VaultInfo | null {
  return vaults.find((v) => v.id === synced?.id) ?? null;
}
