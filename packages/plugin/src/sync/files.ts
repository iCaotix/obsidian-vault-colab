import type { FileStore } from './types.ts';

/**
 * An error of the file system, for example a file without read permission or a
 * name that the system does not accept. It stops the sync of one file, and an
 * error of the service stops the sync of the mount.
 */
export class FileError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = 'FileError';
  }
}

/** The same file layer, but each of its errors is a FileError. */
export function withFileErrors(fs: FileStore): FileStore {
  return new Proxy(fs, {
    get(target, name: keyof FileStore) {
      return async (...args: unknown[]) => {
        try {
          return await (target[name] as (...args: unknown[]) => Promise<unknown>).apply(target, args);
        } catch (e) {
          throw new FileError(e);
        }
      };
    },
  });
}
