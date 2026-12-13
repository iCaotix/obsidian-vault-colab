import { Readable } from 'node:stream';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import { HttpError } from '../errors.ts';

// File content on its way to or from a device (design doc: Trust boundaries,
// file transfers). A transfer uses a socket, buffers, and a file or a git
// process. A device that goes away and does not close its connection uses them
// without a time limit. Thus a transfer without progress ends.

/** The maximum time without progress in a transfer. A slow device must still be able to complete one. */
export const STALL_MS = 30_000;

/**
 * The time starts with the first bytes. Git cannot seek, and it can read for
 * longer before a part at the end of a large file.
 */
export function sendStream(stream: Readable, stallMs: number): ReadableStream<Uint8Array> {
  const body = Readable.toWeb(stream) as ReadableStream<Uint8Array>;
  let timer: NodeJS.Timeout | undefined;
  // This must be after toWeb, which paused the stream. The listener alone starts the stream.
  stream.on('data', () => {
    timer ??= setTimeout(() => stream.destroy(new Error('the download made no progress')), stallMs);
    timer.refresh();
  });
  stream.once('close', () => clearTimeout(timer));
  return body;
}

/**
 * A phone that loses its network frequently does not close the connection. The
 * time starts with the first read. Thus a piece can wait for the previous piece.
 */
export async function* receiveStream(body: ReadableStream<Uint8Array>, stallMs: number): AsyncGenerator<Uint8Array> {
  const source = Readable.fromWeb(body as NodeReadableStream);
  const timer = setTimeout(
    () => source.destroy(new HttpError(408, 'upload_stalled', 'no more data of the piece came')),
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

/** The connection ended before the body of the request was complete, as Node reports it. */
export const isCutOff = (e: unknown): boolean =>
  e instanceof Error && e.message === 'aborted' && (e as NodeJS.ErrnoException).code === 'ECONNRESET';
