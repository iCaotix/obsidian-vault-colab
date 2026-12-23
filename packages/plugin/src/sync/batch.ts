import { LIMITS } from '@vault-collab/shared';
import { ApiError } from '../api.ts';
import type { SyncApi } from './types.ts';

// docs/design/sync.md, Downloads. The sync gets small files in groups. Each group
// starts at the file that the sync needs now, and continues with the next files
// in the sequence of the sync. Thus the device keeps only one group in memory.

/**
 * Mounts at a service that does not have the route for many files: 404 from an
 * older service, or 403 from an older peer, which does not permit it for its
 * remote users. The device then gets each file alone, and that request gives
 * the real error if there is one.
 */
const unsupported = new Set<number>();

export class BlobGroups {
  private readonly api: SyncApi;
  private readonly mountId: number;
  private readonly files: readonly { sha: string; size: number }[];
  private readonly position = new Map<string, number>();
  /** The files of the last group that the sync did not use yet. */
  private readonly got = new Map<string, Uint8Array>();
  /** Shas that a group asked for. The sync gets them alone if the answer did not contain them. */
  private readonly asked = new Set<string>();

  /** `files` are the small files that the sync will possibly pull, in its sequence. */
  constructor(api: SyncApi, mountId: number, files: readonly { sha: string; size: number }[]) {
    this.api = api;
    this.mountId = mountId;
    this.files = files;
    files.forEach((f, i) => {
      if (!this.position.has(f.sha)) this.position.set(f.sha, i);
    });
  }

  async blob(sha: string): Promise<Uint8Array> {
    if (!this.got.has(sha) && !this.asked.has(sha)) await this.getGroup(sha);
    const bytes = this.got.get(sha);
    if (bytes) {
      this.got.delete(sha);
      return bytes;
    }
    return this.api.blob(this.mountId, sha);
  }

  private async getGroup(sha: string): Promise<void> {
    const start = this.position.get(sha);
    if (start === undefined || unsupported.has(this.mountId)) return;
    // The files that the sync did not use stay out of memory.
    this.got.clear();
    const group: string[] = [];
    let bytes = 0;
    for (let i = start; i < this.files.length && group.length < LIMITS.maxBatchFiles; i++) {
      const f = this.files[i]!;
      if (this.asked.has(f.sha) || group.includes(f.sha)) continue;
      if (group.length > 0 && bytes + f.size > LIMITS.maxBatchBytes) break;
      group.push(f.sha);
      bytes += f.size;
    }
    for (const s of group) this.asked.add(s);
    try {
      for (const [s, b] of await this.api.blobs(this.mountId, group)) this.got.set(s, b);
    } catch (e) {
      if (!(e instanceof ApiError && (e.status === 404 || e.status === 403))) throw e;
      unsupported.add(this.mountId);
    }
  }
}
