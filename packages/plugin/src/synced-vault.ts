import type { VaultInfo } from '@vault-colab/shared';

// An Obsidian vault syncs one vault for good (design doc: Vaults). Syncing
// another into the same folder would upload the first one's notes there, and
// going back to a vault synced before would read every note that is gone from
// the folder as deleted, on every device. So the first sync writes down which
// vault it is, and logging in and choosing a vault ask here.

/** The vault this Obsidian vault has synced. */
export interface SyncedVault {
  /** Its service's public key, the same at any address; null until a service told it. */
  service: string | null;
  /** The address it was last synced at. */
  url: string;
  username: string;
  /** Unique at its service, also after the vault was deleted. */
  id: number;
}

/** A service, as a login finds it. */
export interface ServiceAt {
  service: string | null;
  url: string;
}

/** The same service, wherever it is now. Another one may well have the same ids, for other vaults. */
export function sameService(synced: SyncedVault, at: ServiceAt): boolean {
  return synced.service && at.service ? synced.service === at.service : synced.url === at.url;
}

/** The one vault to sync here, of its user's; null for any, as nothing synced yet or that vault was deleted. */
export function lockedVault(synced: SyncedVault | null, vaults: readonly VaultInfo[]): VaultInfo | null {
  return vaults.find((v) => v.id === synced?.id) ?? null;
}
