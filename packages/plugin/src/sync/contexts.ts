import { isInFolder, LIMITS, type SyncLimits, type VaultInfo } from '@vault-colab/shared';
import type { MountContext, Transfer } from './types.ts';

export interface ContextOptions {
  /** Obsidian's config folder, normally ".obsidian". */
  configDir: string;
  /** This plugin's folder, "<configDir>/plugins/vault-colab". */
  pluginDir: string;
  username: string;
  /** Renames seen since the last sync, as vault paths, oldest first. */
  renames: ReadonlyArray<readonly [string, string]>;
  /** The service's limits; the defaults when it does not report them. */
  limits?: SyncLimits;
  /** This device's own file size limit (the setting "Largest file this device syncs"); none when unset. */
  deviceMaxFileBytes?: number | null;
  /** Vault paths of notes that are live right now. */
  live?: (vaultPath: string) => boolean;
  /** Vault paths on the ignore list in the settings, left out of sync in both directions. */
  ignored?: (vaultPath: string) => boolean;
  /** Per vault path, the blob a note last had in common with its live document, when it left live. */
  liveBase?: (vaultPath: string) => string | null;
  /** Told how far a large file has come. */
  progress?: (transfer: Transfer) => void;
  /** Told before a large file is replaced by moving another into its place; the answer is called afterwards. */
  replacing?: (vaultPath: string) => () => void;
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
  // Shares from users of peer services (federation) are folders like any share's.
  const shares = vault.mounts
    .filter((m) => (m.kind === 'share' || m.kind === 'remote') && m.name)
    .sort((a, b) => a.name!.localeCompare(b.name!));
  const shareFolders = shares.map((m) => m.name!);
  const inShare = (p: string) => shareFolders.some((f) => isInFolder(f, p));
  const ownState = (p: string) => p === `${opts.pluginDir}/data.json` || isInFolder(`${opts.pluginDir}/state`, p);
  const incoming = (mountId: number) => `${opts.pluginDir}/state/incoming/${mountId}/`;
  const ignored = opts.ignored ?? (() => false);
  const workspace = new Set([`${opts.configDir}/workspace.json`, `${opts.configDir}/workspace-mobile.json`]);
  const service = (opts.limits ?? LIMITS).maxFileBytes;
  const own = Math.min(service, opts.deviceMaxFileBytes ?? Number.POSITIVE_INFINITY);
  // The device's limit spares the config folder: without its plugins and settings the vault breaks.
  const maxFileBytes = (p: string) => (isInFolder(opts.configDir, p) ? service : own);

  const contexts: MountContext[] = [];
  const root = vault.mounts.find((m) => m.kind === 'root');
  if (root) {
    const ownsRename = (a: string, b: string) => !inShare(a) && !inShare(b);
    contexts.push({
      id: root.id,
      folder: '',
      readOnly: false,
      exclude: (p) => inShare(p) || ownState(p) || hasGitSegment(p) || ignored(p),
      localWins: (p) => workspace.has(p),
      vaultWinsOnFirstSync: (p) => isInFolder(opts.configDir, p),
      live: (p) => opts.live?.(p) ?? false,
      liveBase: (p) => opts.liveBase?.(p) ?? null,
      renames: opts.renames.filter(([a, b]) => ownsRename(a, b)),
      ownsRename,
      username: opts.username,
      limits: opts.limits ?? { ...LIMITS },
      maxFileBytes,
      incoming: incoming(root.id),
      progress: opts.progress,
      replacing: opts.replacing,
    });
  }
  for (const m of shares) {
    const folder = `${m.name}/`;
    const ownsRename = (a: string, b: string) => a.startsWith(folder) && b.startsWith(folder);
    contexts.push({
      id: m.id,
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
      username: opts.username,
      limits: opts.limits ?? { ...LIMITS },
      maxFileBytes,
      incoming: incoming(m.id),
      progress: opts.progress,
      replacing: opts.replacing,
    });
  }
  return contexts;
}

/**
 * The renames to keep after a sync run. A mount that did not finish keeps its
 * renames, so the next run still sends them as renames instead of a delete
 * plus a create. Renames seen while the run was going are kept as well.
 *
 * @param pending the pending list as it is now, possibly grown during the run
 * @param synced how many entries of `pending` the run was given
 * @param unfinished ids of mounts that failed or paused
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
 * Add a rename seen through the vault's `rename` event to the pending list.
 * A file renamed again joins its earlier rename (a→b, b→c is a→c), and one
 * renamed back to where it started drops out. That also undoes the child
 * renames Obsidian reports before a folder rename the plugin reverts.
 */
export function recordRename(pending: [string, string][], from: string, to: string): [string, string][] {
  const earlier = pending.findIndex(([, b]) => b === from);
  if (earlier === -1) return [...pending, [from, to]];
  const start = pending[earlier]![0];
  const rest = pending.filter((_, i) => i !== earlier);
  return start === to ? rest : [...rest, [start, to]];
}
