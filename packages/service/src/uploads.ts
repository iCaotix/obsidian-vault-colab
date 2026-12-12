import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, rm, truncate } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import { LIMITS, type PieceResponse, type UploadResponse } from '@vault-colab/shared';
import { badRequest, conflict, HttpError } from './errors.ts';
import { KeyedMutex } from './git/commit.ts';
import type { StoredBlob } from './git/repo.ts';
import { mib } from './http/context.ts';
import type { RepoManager } from './repos.ts';
import type { RepoRow } from './store/rows.ts';

// Files a device uploads raw before the change that names them (design doc:
// Commit request, large files), whole or in pieces. The bytes go to a file
// under the data folder as they arrive and from there into the clone, so the
// service never holds them in memory; a change by the same user may then name
// the blob by its sha.

/** How long an upload may be named by a change, and how long one waits for its next piece. A sync takes seconds. */
export const UPLOAD_TTL_MS = 60 * 60 * 1000;

/** An upload some pieces of which are here. */
interface Transfer {
  file: string;
  size: number;
  /** The file's length: what came whole. */
  received: number;
  until: number;
}

/** A piece as a device sends it: where in the file it belongs, of how many bytes in all. */
export interface Piece {
  sha: string;
  size: number;
  offset: number;
  body: ReadableStream<Uint8Array> | null;
}

export class Uploads {
  private readonly dir: string;
  private readonly repos: RepoManager;
  private readonly now: () => number;
  /** `user:repo:sha` to the blob and when its upload ends being usable. In memory: a restart asks for the file again. */
  private readonly held = new Map<string, { blob: StoredBlob; until: number }>();
  /** Uploads under way, under the same keys. */
  private readonly transfers = new Map<string, Transfer>();
  /** One piece of a transfer at a time: two devices of a user may send the same file. */
  private readonly mutex = new KeyedMutex();

  constructor(dir: string, repos: RepoManager, now: () => number = Date.now) {
    this.dir = dir;
    this.repos = repos;
    this.now = now;
  }

  /** Files left over from a run that stopped mid-upload. */
  async clear(): Promise<void> {
    this.transfers.clear();
    await rm(this.dir, { recursive: true, force: true });
  }

  /** Forget what nobody named or went on with in time (main.ts, every few minutes). */
  async sweep(): Promise<void> {
    const t = this.now();
    for (const [k, v] of this.held) if (v.until < t) this.held.delete(k);
    for (const k of [...this.transfers.keys()]) {
      await this.mutex.run(k, async () => {
        const transfer = this.transfers.get(k);
        if (transfer && transfer.until < this.now()) await this.drop(k, transfer);
      });
    }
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
    await mkdir(this.dir, { recursive: true });
    const file = join(this.dir, randomUUID());
    try {
      const size = await append(file, body, maxBytes, tooLarge);
      const sha = await this.repos.storeFile(row, file);
      this.remember(userId, row.id, { sha, size });
      return { sha, size };
    } finally {
      await rm(file, { force: true });
    }
  }

  /**
   * Take one piece of a file named by the sha it will have. Answers what is
   * here by now, or, after the last piece, the blob. A piece that does not go
   * on where the last one ended is refused with where that is: so a device
   * resumes, and makes good an answer it never got.
   *
   * Whether the clone has the blob already is not said: that would tell a
   * recipient what is in the repo outside of their folder.
   */
  async receivePiece(
    row: RepoRow,
    userId: number,
    { sha, size, offset, body }: Piece,
    maxBytes: number,
  ): Promise<PieceResponse | UploadResponse> {
    if (size > maxBytes) {
      await discard(body);
      throw new HttpError(413, 'file_too_large', `the file is larger than ${mib(maxBytes)}`);
    }
    const k = key(userId, row.id, sha);
    return this.mutex.run(k, async () => {
      const done = this.uploaded(userId, row.id, sha);
      if (done) {
        await discard(body);
        return { ...done };
      }
      let transfer = this.transfers.get(k);
      if (transfer && (transfer.size !== size || transfer.until < this.now())) {
        await this.drop(k, transfer);
        transfer = undefined;
      }
      const received = transfer?.received ?? 0;
      if (offset !== received) {
        await discard(body);
        throw conflict('upload_offset', `the next piece starts at ${received}`, { received });
      }
      if (!transfer) {
        await mkdir(this.dir, { recursive: true });
        transfer = { file: join(this.dir, randomUUID()), size, received: 0, until: 0 };
        this.transfers.set(k, transfer);
      }
      transfer.until = this.now() + UPLOAD_TTL_MS;
      const room = Math.min(LIMITS.pieceBytes, size - received);
      try {
        const bytes = await append(
          transfer.file,
          body,
          room,
          () => new HttpError(413, 'piece_too_large', `this piece may have ${room} bytes`),
        );
        if (bytes === 0) throw badRequest('the piece is empty');
        transfer.received += bytes;
      } catch (e) {
        // What came of it is cut off again, so `received` stays true.
        if (received === 0) await this.drop(k, transfer);
        else await truncate(transfer.file, received);
        throw e;
      }
      transfer.until = this.now() + UPLOAD_TTL_MS;
      if (transfer.received < size) return { received: transfer.received };
      try {
        const stored = await this.repos.storeFile(row, transfer.file);
        if (stored !== sha) throw conflict('upload_mismatch', 'the file that arrived has another sha');
        const blob = { sha, size };
        this.remember(userId, row.id, blob);
        return { ...blob };
      } finally {
        await this.drop(k, transfer);
      }
    });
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

  private async drop(k: string, transfer: Transfer): Promise<void> {
    this.transfers.delete(k);
    await rm(transfer.file, { force: true });
  }
}

const key = (userId: number, repoId: number, sha: string) => `${userId}:${repoId}:${sha}`;

/** Add a request's body to a file: how many bytes. Throws `tooLarge` as soon as it passes `max`. */
async function append(
  file: string,
  body: ReadableStream<Uint8Array> | null,
  max: number,
  tooLarge: () => HttpError,
): Promise<number> {
  if (!body) throw badRequest('the request has no body');
  let size = 0;
  const count = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      size += chunk.byteLength;
      done(size > max ? tooLarge() : null, chunk);
    },
  });
  await pipeline(Readable.fromWeb(body as NodeReadableStream), count, createWriteStream(file, { flags: 'a' }));
  return size;
}

/**
 * Read a piece that is not wanted to its end. Answered before that, the
 * connection is cut while the device still sends, and it sees a network error
 * in place of the answer. More than a piece is not worth the wait.
 */
async function discard(body: ReadableStream<Uint8Array> | null): Promise<void> {
  if (!body) return;
  let size = 0;
  try {
    for await (const chunk of Readable.fromWeb(body as NodeReadableStream)) {
      size += (chunk as Uint8Array).byteLength;
      if (size > LIMITS.pieceBytes) return;
    }
  } catch {
    // The device went away: nobody waits for the answer either.
  }
}
