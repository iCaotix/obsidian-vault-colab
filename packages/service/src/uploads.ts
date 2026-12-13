import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, rm, truncate } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { LIMITS, type PieceResponse, type UploadResponse } from '@vault-colab/shared';
import { badRequest, conflict, HttpError } from './errors.ts';
import { KeyedMutex } from './git/commit.ts';
import type { StoredBlob } from './git/repo.ts';
import { mib } from './http/context.ts';
import type { RepoManager } from './repos.ts';
import type { RepoRow } from './store/rows.ts';

// Files that a device uploads as raw bytes and in pieces, before the change
// that identifies them (design doc: Commit request, large files). The bytes go
// to a file below the data folder when they come, and from there into the
// clone. Thus the service never has the full file in memory. After that, a
// change by the same user can identify the blob by its sha.

/**
 * The time during which a change can use an upload, and the maximum time that
 * an upload waits for its next piece. A sync takes some seconds.
 */
export const UPLOAD_TTL_MS = 60 * 60 * 1000;

/** An upload that has some of its pieces. */
interface Transfer {
  file: string;
  size: number;
  /** The length of the file: the pieces that came fully. */
  received: number;
  until: number;
}

/** A piece as a device sends it: its position in the file, and the total number of bytes. */
interface Piece {
  sha: string;
  size: number;
  offset: number;
  body: AsyncIterable<Uint8Array> | null;
}

export class Uploads {
  private readonly dir: string;
  private readonly repos: RepoManager;
  private readonly now: () => number;
  /**
   * `user:repo:sha`, with the blob and the time when its upload expires. This
   * map is in memory. After a restart, the service asks for the file again.
   */
  private readonly held = new Map<string, { blob: StoredBlob; until: number }>();
  /** Uploads in progress, with the same keys. */
  private readonly transfers = new Map<string, Transfer>();
  /** Only one piece of a transfer at a time, because two devices of a user can send the same file. */
  private readonly mutex = new KeyedMutex();

  constructor(dir: string, repos: RepoManager, now: () => number = Date.now) {
    this.dir = dir;
    this.repos = repos;
    this.now = now;
  }

  /** Removes the files that stay when the service stops during an upload. */
  async clear(): Promise<void> {
    this.transfers.clear();
    await rm(this.dir, { recursive: true, force: true });
  }

  /**
   * Deletes the uploads that no change used, and that no device continued, in
   * the time limit (main.ts, at intervals of some minutes).
   */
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
   * Accepts one piece of a file. The sha of the full file identifies it.
   * Returns the number of bytes that are here, or the blob after the last
   * piece. If a piece does not start where the last one ended, the service
   * rejects it and gives the correct position. Thus a device can continue an
   * upload, also after a lost answer.
   *
   * The answer does not tell if the clone has the blob already. With that data,
   * a recipient can find the contents of the repo outside their folder.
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
        return done;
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
        const bytes = await append(transfer.file, body, room);
        if (bytes === 0) throw badRequest('the piece is empty');
        transfer.received += bytes;
      } catch (e) {
        // Remove the bytes of this piece from the file again. Thus `received` stays correct.
        if (received === 0) await this.drop(k, transfer);
        else await truncate(transfer.file, received);
        throw e;
      }
      if (transfer.received < size) return { received: transfer.received };
      try {
        const stored = await this.repos.storeFile(row, transfer.file);
        if (stored !== sha) throw conflict('upload_mismatch', 'the uploaded file has a different sha');
        const blob = { sha, size };
        this.held.set(k, { blob, until: this.now() + UPLOAD_TTL_MS });
        return blob;
      } finally {
        await this.drop(k, transfer);
      }
    });
  }

  /**
   * A blob that this user uploaded to this repo less than one hour ago, or
   * undefined. A change can use only such a blob. A sha from a different source
   * must never copy a file from outside a shared folder into it.
   */
  uploaded(userId: number, repoId: number, sha: string): StoredBlob | undefined {
    const entry = this.held.get(key(userId, repoId, sha));
    if (!entry || entry.until < this.now()) return undefined;
    return entry.blob;
  }

  private async drop(k: string, transfer: Transfer): Promise<void> {
    this.transfers.delete(k);
    await rm(transfer.file, { force: true });
  }
}

const key = (userId: number, repoId: number, sha: string) => `${userId}:${repoId}:${sha}`;

/**
 * Adds the body of a request to a file and returns the number of bytes. Rejects
 * the body immediately when it is larger than `max`. bodyLimit of Hono is not
 * applicable here. It keeps a body without a Content-Length in memory to count
 * it.
 */
async function append(file: string, body: AsyncIterable<Uint8Array> | null, max: number): Promise<number> {
  if (!body) throw badRequest('the request has no body');
  let size = 0;
  async function* counted(chunks: AsyncIterable<Uint8Array>) {
    for await (const chunk of chunks) {
      size += chunk.byteLength;
      if (size > max) throw new HttpError(413, 'piece_too_large', `the maximum size of this piece is ${max} bytes`);
      yield chunk;
    }
  }
  await pipeline(body, counted, createWriteStream(file, { flags: 'a' }));
  return size;
}

/**
 * Reads a piece that is not necessary to its end. If the service answers
 * earlier, the connection closes while the device still sends. The device then
 * sees a network error and not the answer. The service does not wait for more
 * than the size of one piece.
 */
async function discard(body: AsyncIterable<Uint8Array> | null): Promise<void> {
  if (!body) return;
  let size = 0;
  try {
    for await (const chunk of body) {
      size += chunk.byteLength;
      if (size > LIMITS.pieceBytes) return;
    }
  } catch {
    // The device closed the connection. No client waits for the answer.
  }
}
