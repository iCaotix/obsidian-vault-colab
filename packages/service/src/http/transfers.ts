import { Readable } from 'node:stream';
import { HttpError } from '../errors.ts';

// File content on its way to or from a device (design doc: Large files). Each
// transfer holds a socket, buffers and a file or a git process for as long as
// the device takes, and one that went away without closing its connection
// takes forever: some sixty of those ended the service at the container's
// 256 MiB. So only so many run at once, and one that stands still ends.

/** How long a transfer may stand still: at 64 KiB a step, a device that gets 3 KB a second still gets through. */
export const STALL_MS = 30_000;

/** Requests of one kind under way at once: so many for a user, and so many for all of them together. */
export class Slots {
  private readonly perUser: number;
  private readonly total: number;
  private readonly held = new Map<number, number>();
  private underWay = 0;

  constructor(perUser: number, total: number) {
    this.perUser = perUser;
    this.total = total;
  }

  /** Takes a slot and answers how to give it back, which counts once. Without a free one 429, which the plugin waits out. */
  take(userId: number): () => void {
    const mine = this.held.get(userId) ?? 0;
    if (mine >= this.perUser || this.underWay >= this.total) {
      throw new HttpError(429, 'rate_limited', 'too many files on their way at once', { retry_after: 5 });
    }
    this.held.set(userId, mine + 1);
    this.underWay++;
    let given = false;
    return () => {
      if (given) return;
      given = true;
      this.underWay--;
      const left = this.held.get(userId)! - 1;
      if (left > 0) this.held.set(userId, left);
      else this.held.delete(userId);
    };
  }
}

/**
 * A stream as a response's body. It ends with an error, and the connection with
 * it, when the device stops reading. The time counts from the first bytes: git
 * cannot seek, and before a part far into a large file it may read for longer.
 */
export function sendStream(stream: Readable, stallMs: number): ReadableStream<Uint8Array> {
  const body = Readable.toWeb(stream) as ReadableStream<Uint8Array>;
  let timer: NodeJS.Timeout | undefined;
  // After toWeb, which paused the stream: this listener alone would start it.
  stream.on('data', () => {
    timer ??= setTimeout(() => stream.destroy(new Error('a download stood still')), stallMs);
    timer.refresh();
  });
  stream.once('close', () => clearTimeout(timer));
  return body;
}

/** A request whose connection ended before its body did, as Node tells of it. */
export const isCutOff = (e: unknown): boolean =>
  e instanceof Error && e.message === 'aborted' && (e as NodeJS.ErrnoException).code === 'ECONNRESET';
