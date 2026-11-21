import { isInFolder, type VaultInfo } from '@vault-colab/shared';
import type { MountContext } from './types.ts';

export interface ContextOptions {
  /** Obsidian's config folder, normally ".obsidian". */
  configDir: string;
  /** This plugin's folder, "<configDir>/plugins/vault-colab". */
  pluginDir: string;
  username: string;
  /** Renames seen since the last sync, as vault paths, oldest first. */
  renames: ReadonlyArray<readonly [string, string]>;
}

/**
 * Never synced, in any mount: Git metadata, and Finder's .DS_Store, which
 * macOS writes into every folder it shows and which would only produce
 * binary conflict copies between Macs.
 */
const hasGitSegment = (p: string) =>
  p.split('/').some((s) => s.toLowerCase() === '.git') || p === '.DS_Store' || p.endsWith('/.DS_Store');

/**
 * The sync contexts of one vault: the root mount first, then the share mounts
 * by name (design doc: Sync algorithm). Revoked share mounts are included so
 * their sync can notice and clean up.
 */
export function mountContexts(vault: VaultInfo, opts: ContextOptions): MountContext[] {
  const shares = vault.mounts
    .filter((m) => m.kind === 'share' && m.name)
    .sort((a, b) => a.name!.localeCompare(b.name!));
  const shareFolders = shares.map((m) => m.name!);
  const inShare = (p: string) => shareFolders.some((f) => isInFolder(f, p));
  const ownState = (p: string) => p === `${opts.pluginDir}/data.json` || isInFolder(`${opts.pluginDir}/state`, p);
  const workspace = new Set([`${opts.configDir}/workspace.json`, `${opts.configDir}/workspace-mobile.json`]);

  const contexts: MountContext[] = [];
  const root = vault.mounts.find((m) => m.kind === 'root');
  if (root) {
    contexts.push({
      id: root.id,
      folder: '',
      readOnly: false,
      exclude: (p) => inShare(p) || ownState(p) || hasGitSegment(p),
      localWins: (p) => workspace.has(p),
      renames: opts.renames.filter(([a, b]) => !inShare(a) && !inShare(b)),
      username: opts.username,
    });
  }
  for (const m of shares) {
    const folder = `${m.name}/`;
    contexts.push({
      id: m.id,
      folder,
      readOnly: m.mode === 'ro',
      exclude: hasGitSegment,
      localWins: () => false,
      renames: opts.renames
        .filter(([a, b]) => a.startsWith(folder) && b.startsWith(folder))
        .map(([a, b]) => [a.slice(folder.length), b.slice(folder.length)] as const),
      username: opts.username,
    });
  }
  return contexts;
}
