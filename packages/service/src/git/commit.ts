import { type BareRepo, type Content, type Identity, type IndexChange, PushRejectedError } from './repo.ts';

/** The paths are repo paths. The sha is the blob that the client expects to replace. */
export type CheckedChange =
  | { op: 'create'; path: string; content: Content; mtime?: number }
  | { op: 'update'; path: string; sha: string; content: Content; mtime?: number }
  | { op: 'delete'; path: string; sha: string }
  | { op: 'rename'; fromPath: string; path: string; sha: string; content?: Content; mtime?: number };

export class ConflictError extends Error {
  readonly paths: string[];

  constructor(paths: string[]) {
    super(`the paths are out of date or have conflicts: ${paths.join(', ')}`);
    this.name = 'ConflictError';
    this.paths = paths;
  }
}

export class PushRetriesExhaustedError extends Error {
  constructor() {
    super('the host rejected the push at each attempt');
    this.name = 'PushRetriesExhaustedError';
  }
}

export interface CommitChangesOptions {
  changes: readonly CheckedChange[];
  author: Identity;
  committer: Identity;
  message: string;
  /** The total number of attempts, with the first one. */
  maxAttempts?: number;
  /** Runs with the head after each fetch, before the code uses it. */
  afterFetch?: (head: string | null) => Promise<void>;
  /** For tests. It runs after the code makes the commit and before it pushes the commit. */
  beforePush?: (attempt: number) => Promise<void>;
}

/**
 * If the host rejects the push, start again (docs/design/api.md, How the
 * service commits). The caller has the lock of the repo.
 */
export async function commitChanges(repo: BareRepo, opts: CommitChangesOptions): Promise<string> {
  const maxAttempts = opts.maxAttempts ?? 4;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const head = await repo.fetch();
    await opts.afterFetch?.(head);
    await verifyExpectations(repo, head, opts.changes);
    const commit = await repo.buildCommit({
      parent: head,
      changes: opts.changes.map(toIndexChange),
      author: opts.author,
      committer: opts.committer,
      message: opts.message,
    });
    await opts.beforePush?.(attempt);
    try {
      await repo.push(commit);
      return commit;
    } catch (e) {
      if (e instanceof PushRejectedError) continue;
      throw e;
    }
  }
  throw new PushRetriesExhaustedError();
}

export async function verifyExpectations(repo: BareRepo, head: string | null, changes: readonly CheckedChange[]) {
  const paths = changes.flatMap((c) => (c.op === 'rename' ? [c.fromPath, c.path] : [c.path]));
  const current = head ? await repo.entriesAt(head, paths) : new Map();
  const stale: string[] = [];
  for (const c of changes) {
    if (c.op === 'create') {
      if (current.has(c.path)) stale.push(c.path);
    } else if (c.op === 'rename') {
      if (current.get(c.fromPath)?.sha !== c.sha) stale.push(c.fromPath);
      if (current.has(c.path)) stale.push(c.path);
    } else if (current.get(c.path)?.sha !== c.sha) {
      stale.push(c.path);
    }
  }
  if (stale.length > 0) throw new ConflictError(stale);
}

export function toIndexChange(c: CheckedChange): IndexChange {
  switch (c.op) {
    case 'create':
    case 'update':
      return { op: 'upsert', path: c.path, content: c.content };
    case 'delete':
      return { op: 'delete', path: c.path };
    case 'rename':
      return c.content
        ? { op: 'rename', fromPath: c.fromPath, path: c.path, content: c.content }
        : { op: 'rename', fromPath: c.fromPath, path: c.path };
  }
}

/** Runs asynchronous work for each key in sequence. */
export class KeyedMutex {
  private tails = new Map<string, Promise<unknown>>();

  async run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    const current = previous.catch(() => undefined).then(fn);
    this.tails.set(key, current);
    try {
      return await current;
    } finally {
      if (this.tails.get(key) === current) this.tails.delete(key);
    }
  }
}
