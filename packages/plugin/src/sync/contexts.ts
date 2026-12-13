import { isInFolder, LIMITS, type SyncLimits, type VaultInfo } from '@vault-colab/shared';
import type { MountContext, Transfer } from './types.ts';

export interface ContextOptions {
  /** The config folder of Obsidian, usually ".obsidian". */
  configDir: string;
  /** The folder of this plugin, "<configDir>/plugins/vault-colab". */
  pluginDir: string;
  username: string;
  /** Renames after the last sync, as vault paths. The oldest rename is first. */
  renames: ReadonlyArray<readonly [string, string]>;
  /** The limits of the service, or the defaults if the service does not give them. */
  limits?: SyncLimits;
  /**
   * The file size limit of this device (the setting "Largest file this device
   * syncs"). There is no limit if this is not set.
   */
  deviceMaxFileBytes?: number | null;
  /** The vault paths of notes that are live now. */
  live?: (vaultPath: string) => boolean;
  /** The vault paths in the ignore list of the settings. The device does not sync them in the two directions. */
  ignored?: (vaultPath: string) => boolean;
  /**
   * For each vault path: the last blob that a note had in common with its live
   * document, at the end of its live state.
   */
  liveBase?: (vaultPath: string) => string | null;
  /** Gets the progress of the transfer of a large file. */
  progress?: (transfer: Transfer) => void;
  /** Runs before the sync replaces a large file with a new one. The returned function runs after that. */
  replacing?: (vaultPath: string) => () => void;
}

/**
 * Files that never sync, in all the mounts: Git metadata, and the .DS_Store
 * files of Finder. macOS writes .DS_Store into each folder that it shows.
 * Between Macs, these files only cause binary conflict copies.
 */
const hasGitSegment = (p: string) =>
  p.split('/').some((s) => s.toLowerCase() === '.git') || p === '.DS_Store' || p.endsWith('/.DS_Store');

/**
 * The sync contexts of one vault: first the root mount, then the share mounts
 * by name (design doc: Sync algorithm). Revoked share mounts are included,
 * because their sync must find the end of the share and remove the files.
 */
export function mountContexts(vault: VaultInfo, opts: ContextOptions): MountContext[] {
  // Shares from users of peer services (federation) are folders, the same as all other shares.
  const shares = vault.mounts
    .filter((m) => (m.kind === 'share' || m.kind === 'remote') && m.name)
    .sort((a, b) => a.name!.localeCompare(b.name!));
  const shareFolders = shares.map((m) => m.name!);
  const inShare = (p: string) => shareFolders.some((f) => isInFolder(f, p));
  const ownState = (p: string) => p === `${opts.pluginDir}/data.json` || isInFolder(`${opts.pluginDir}/state`, p);
  const ignored = opts.ignored ?? (() => false);
  const workspace = new Set([`${opts.configDir}/workspace.json`, `${opts.configDir}/workspace-mobile.json`]);
  const service = (opts.limits ?? LIMITS).maxFileBytes;
  const own = Math.min(service, opts.deviceMaxFileBytes ?? Number.POSITIVE_INFINITY);
  // The limit of the device does not apply to the config folder. Without its
  // plugins and settings, the vault does not operate correctly.
  const maxFileBytes = (p: string) => (isInFolder(opts.configDir, p) ? service : own);

  /** The values that are the same for all the mounts. */
  const common = (id: number) => ({
    id,
    username: opts.username,
    limits: opts.limits ?? { ...LIMITS },
    maxFileBytes,
    incoming: `${opts.pluginDir}/state/incoming/${id}/`,
    progress: opts.progress,
    replacing: opts.replacing,
  });

  const contexts: MountContext[] = [];
  const root = vault.mounts.find((m) => m.kind === 'root');
  if (root) {
    const ownsRename = (a: string, b: string) => !inShare(a) && !inShare(b);
    contexts.push({
      ...common(root.id),
      folder: '',
      readOnly: false,
      exclude: (p) => inShare(p) || ownState(p) || hasGitSegment(p) || ignored(p),
      localWins: (p) => workspace.has(p),
      vaultWinsOnFirstSync: (p) => isInFolder(opts.configDir, p),
      live: (p) => opts.live?.(p) ?? false,
      liveBase: (p) => opts.liveBase?.(p) ?? null,
      renames: opts.renames.filter(([a, b]) => ownsRename(a, b)),
      ownsRename,
    });
  }
  for (const m of shares) {
    const folder = `${m.name}/`;
    const ownsRename = (a: string, b: string) => a.startsWith(folder) && b.startsWith(folder);
    contexts.push({
      ...common(m.id),
      folder,
      readOnly: m.mode === 'ro',
      exclude: (p) => hasGitSegment(p) || ignored(p),
      localWins: () => false,
      vaultWinsOnFirstSync: () => false,
      live: (p) => opts.live?.(folder + p) ?? false,
      liveBase: (p) => opts.liveBase?.(folder + p) ?? null,
      renames: opts.renames
        .filter(([a, b]) => ownsRename(a, b))
        .map(([a, b]) => [a.slice(folder.length), b.slice(folder.length)] as const),
      ownsRename,
    });
  }
  return contexts;
}

/**
 * The renames to keep after a sync run. If a mount did not complete its sync,
 * its renames stay. Thus the next run sends them again as renames, and not as a
 * deletion and a new file. Renames that occurred during the run also stay.
 *
 * @param pending the list at this time, which can be longer than at the start
 * of the run
 * @param synced the number of entries of `pending` that the run received
 * @param unfinished ids of mounts that had an error or are paused
 */
export function renamesToKeep(
  pending: ReadonlyArray<readonly [string, string]>,
  synced: number,
  contexts: readonly MountContext[],
  unfinished: ReadonlySet<number>,
): [string, string][] {
  const open = contexts.filter((c) => unfinished.has(c.id));
  return pending.filter(([a, b], i) => i >= synced || open.some((c) => c.ownsRename(a, b))).map(([a, b]) => [a, b]);
}

/**
 * Add a rename from the `rename` event of the vault to the list. A second
 * rename of the same file joins the first one (a→b, b→c becomes a→c). If a file
 * gets its first name again, its entry goes away. This also removes the child
 * renames that Obsidian reports before a folder rename that the plugin reverts.
 */
export function recordRename(pending: [string, string][], from: string, to: string): [string, string][] {
  const earlier = pending.findIndex(([, b]) => b === from);
  if (earlier === -1) return [...pending, [from, to]];
  const start = pending[earlier]![0];
  const rest = pending.filter((_, i) => i !== earlier);
  return start === to ? rest : [...rest, [start, to]];
}
