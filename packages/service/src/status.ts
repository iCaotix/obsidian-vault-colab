import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { ServiceConnections } from '@vault-collab/shared';
import { SNAPSHOT_NAME } from './backup.ts';
import type { Config } from './config.ts';

export type Connections = ServiceConnections;

const readText = async (file: string) => {
  try {
    return (await readFile(file, 'utf8')).trim();
  } catch {
    return null;
  }
};

/** Null if there is no file, for `max`, and for the "no limit" value of cgroup v1, which is near 2^63. */
const bytes = (text: string | null) => (text && /^\d+$/.test(text) && Number(text) < 2 ** 60 ? Number(text) : null);

/**
 * The memory use includes the page cache, as the kernel counts it for the OOM
 * killer. Null outside a container or without a limit.
 */
export async function cgroupMemory(root = '/sys/fs/cgroup'): Promise<{ limit: number | null; current: number | null }> {
  const v2 = await readText(join(root, 'memory.max'));
  if (v2 !== null) return { limit: bytes(v2), current: bytes(await readText(join(root, 'memory.current'))) };
  return {
    limit: bytes(await readText(join(root, 'memory', 'memory.limit_in_bytes'))),
    current: bytes(await readText(join(root, 'memory', 'memory.usage_in_bytes'))),
  };
}

/** Null when snapshots are off. */
export async function snapshotInfo(
  config: Pick<Config, 'backupDir' | 'backupIntervalMs'>,
): Promise<{ every_ms: number; at: string | null; bytes: number | null } | null> {
  if (config.backupIntervalMs <= 0) return null;
  try {
    const s = await stat(join(config.backupDir, SNAPSHOT_NAME));
    return { every_ms: config.backupIntervalMs, at: s.mtime.toISOString(), bytes: s.size };
  } catch {
    return { every_ms: config.backupIntervalMs, at: null, bytes: null };
  }
}
