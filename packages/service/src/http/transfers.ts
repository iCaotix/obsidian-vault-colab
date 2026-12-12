import { Readable } from 'node:stream';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import { HttpError } from '../errors.ts';

// File content on its way to or from a device (design doc: Large files). Each
// transfer holds a socket, buffers and a file or a git process for as long as
// the device takes, and one that went away without closing its connection
// takes forever: some sixty of those ended the service at the container's
// 256 MiB. So only so many run at once, and one that stands still ends.

/** How long a transfer may stand still: at 64 KiB a step, a device that gets 3 KB a second still gets through. */
export const STALL_MS = 30_000;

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

/**
 * A request's body as it arrives. A phone that lost its network often closes
 * no connection: a body of which nothing more comes ends. The time counts
 * from the first read, so a piece may wait for the one before it.
 */
export async function* receiveStream(body: ReadableStream<Uint8Array>, stallMs: number): AsyncGenerator<Uint8Array> {
  const source = Readable.fromWeb(body as NodeReadableStream);
  const timer = setTimeout(
    () => source.destroy(new HttpError(408, 'upload_stalled', 'nothing more of the piece arrived')),
    stallMs,
  );
  try {
    for await (const chunk of source) {
      timer.refresh();
      yield chunk;
    }
  } finally {
    clearTimeout(timer);
  }
}

/** A request whose connection ended before its body did, as Node tells of it. */
export const isCutOff = (e: unknown): boolean =>
  e instanceof Error && e.message === 'aborted' && (e as NodeJS.ErrnoException).code === 'ECONNRESET';
