import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import type { UploadResponse } from '@vault-colab/shared';
import { HttpError } from './errors.ts';
import type { StoredBlob } from './git/repo.ts';
import { mib } from './http/context.ts';
import type { RepoManager } from './repos.ts';
import type { RepoRow } from './store/rows.ts';

// Files a device uploads raw before the change that names them (design doc:
// Commit request, large files). The body goes to a file under the data
// folder as it arrives and from there into the clone, so the service never
// holds it in memory; a change by the same user may then name the blob by
// its sha.

/** How long an upload may be named by a change. A sync names it within seconds. */
export const UPLOAD_TTL_MS = 60 * 60 * 1000;

export class Uploads {
  private readonly dir: string;
  private readonly repos: RepoManager;
  private readonly now: () => number;
  /** `user:repo:sha` to the blob and when its upload ends being usable. In memory: a restart asks for the file again. */
  private readonly held = new Map<string, { blob: StoredBlob; until: number }>();

  constructor(dir: string, repos: RepoManager, now: () => number = Date.now) {
    this.dir = dir;
    this.repos = repos;
    this.now = now;
  }

  /** Files left over from a run that stopped mid-upload. */
  async clear(): Promise<void> {
    await rm(this.dir, { recursive: true, force: true });
  }

  /**
   * Take a request body into a repo's clone as a blob: its sha and size.
   * Refused with 413 as soon as it passes `maxBytes`, or at once when its
   * Content-Length says so; Hono's bodyLimit is no use here, since it holds
   * a body without a Content-Length in memory to count it.
   */
  async receive(
    row: RepoRow,
    userId: number,
    body: ReadableStream<Uint8Array> | null,
    declared: string | undefined,
    maxBytes: number,
  ): Promise<UploadResponse> {
    const tooLarge = () => new HttpError(413, 'file_too_large', `the file is larger than ${mib(maxBytes)}`);
    if (declared !== undefined && Number(declared) > maxBytes) throw tooLarge();
    if (!body) throw new HttpError(400, 'bad_request', 'the request has no body');
    await mkdir(this.dir, { recursive: true });
    const file = join(this.dir, randomUUID());
    let size = 0;
    const count = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        size += chunk.byteLength;
        done(size > maxBytes ? tooLarge() : null, chunk);
      },
    });
    try {
      await pipeline(Readable.fromWeb(body as NodeReadableStream), count, createWriteStream(file));
      const sha = await this.repos.storeFile(row, file);
      this.remember(userId, row.id, { sha, size });
      return { sha, size };
    } finally {
      await rm(file, { force: true });
    }
  }

  /**
   * A blob this user uploaded to this repo within the last hour; undefined
   * otherwise. A change names only such a blob: a sha alone, learned
   * elsewhere, must never copy a file from outside a shared folder into it.
   */
  uploaded(userId: number, repoId: number, sha: string): StoredBlob | undefined {
    const entry = this.held.get(key(userId, repoId, sha));
    if (!entry || entry.until < this.now()) return undefined;
    return entry.blob;
  }

  private remember(userId: number, repoId: number, blob: StoredBlob): void {
    const t = this.now();
    for (const [k, v] of this.held) if (v.until < t) this.held.delete(k);
    this.held.set(key(userId, repoId, blob.sha), { blob, until: t + UPLOAD_TTL_MS });
  }
}

const key = (userId: number, repoId: number, sha: string) => `${userId}:${repoId}:${sha}`;
