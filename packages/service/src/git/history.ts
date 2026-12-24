import { isValidRelPath } from '@vault-collab/shared';
import { gitStream } from './exec.ts';
import type { BareRepo } from './repo.ts';

// The history of a repo (docs/design/history.md). This code only reads commits,
// which never change. Thus it needs no lock.

/** The branch head before the last force push. It keeps the old commits in the clone. */
export const LOST_REF = 'refs/vault-collab-lost/head';

export interface LoggedChange {
  status: 'A' | 'M' | 'D' | 'R';
  /** As Git has them. `oldPath` is only for a rename. */
  gitPath: string;
  oldPath?: string;
  /** Null for a missing file. For a file in Git LFS, the sha of its content if the service knows it. */
  oldSha: string | null;
  newSha: string | null;
}

export interface LoggedCommit {
  commit: string;
  /** The first parent, or null for the first commit of a repo. */
  parent: string | null;
  merge: boolean;
  author: string;
  /** In milliseconds. */
  at: number;
  subject: string;
  changes: LoggedChange[];
}

const FORMAT = '--format=%x02%H%x00%P%x00%an%x00%at%x00%s';
/** The first part of a commit. No path and no mode starts with this character. */
const START = '\x02';
const COMMIT = /^[0-9a-f]{40}$/;
const FILE_MODE = /^100/;

/**
 * The commits from `heads`, the newest first, each with its changed files. The
 * end of the loop of the caller ends git.
 */
export async function* log(
  repo: BareRepo,
  heads: readonly string[],
  options: readonly string[],
  gitPath?: string,
): AsyncGenerator<LoggedCommit> {
  const path = gitPath === undefined ? [] : [gitPath];
  // A path can contain the characters * and [, which are a pattern in `git log`.
  const args = [
    '--literal-pathspecs',
    'log',
    '-z',
    '--raw',
    '--no-abbrev',
    FORMAT,
    ...options,
    ...heads,
    '--',
    ...path,
  ];
  const shown = (sha: string) => repo.shown(sha);
  let open: LoggedCommit | null = null;
  // Each commit: "\x02<sha>", its parents, author, time and subject. Then
  // "\n:<modes> <shas> <status>" and one path, or two paths for a rename. Each
  // part ends with "\0", and only the first change has the "\n".
  for await (const [first, next] of fields(gitStream(args, { cwd: repo.dir }))) {
    if (first.startsWith(START) && COMMIT.test(first.slice(1))) {
      if (open) yield open;
      const [parents, author, at, subject] = [await next(), await next(), await next(), await next()];
      open = {
        commit: first.slice(1),
        parent: parents.split(' ')[0] || null,
        merge: parents.includes(' '),
        author,
        at: Number(at) * 1000,
        subject,
        changes: [],
      };
      continue;
    }
    const [oldMode, newMode, oldSha, newSha, state] = first.replace(/^\n?:/, '').split(' ');
    const status = state?.[0] as LoggedChange['status'] | undefined;
    const before = await next();
    const after = status === 'R' ? await next() : before;
    const had = FILE_MODE.test(oldMode ?? '');
    const has = FILE_MODE.test(newMode ?? '');
    if (!open || (!had && !has) || !isValidRelPath(before) || !isValidRelPath(after)) continue;
    open.changes.push({
      status: status === 'R' ? 'R' : !had ? 'A' : !has ? 'D' : 'M',
      gitPath: after,
      ...(status === 'R' ? { oldPath: before } : {}),
      oldSha: had ? shown(oldSha!) : null,
      newSha: has ? shown(newSha!) : null,
    });
  }
  if (open) yield open;
}

/** The parts of a stream that each end with "\0". `next` reads one more part. */
async function* fields(stream: AsyncIterable<Buffer>): AsyncGenerator<[string, () => Promise<string>]> {
  async function* split() {
    let rest: Buffer = Buffer.alloc(0);
    for await (const chunk of stream) {
      rest = Buffer.concat([rest, chunk]);
      let at = 0;
      for (let end = rest.indexOf(0); end !== -1; end = rest.indexOf(0, at)) {
        yield rest.toString('utf8', at, end);
        at = end + 1;
      }
      rest = rest.subarray(at);
    }
    // The subject of the last commit, if that commit changed no file.
    if (rest.length > 0) yield rest.toString('utf8');
  }
  const parts = split();
  const next = async () => {
    const { value, done } = await parts.next();
    return done ? '' : value;
  };
  try {
    for (let part = await parts.next(); !part.done; part = await parts.next()) yield [part.value, next];
  } finally {
    await parts.return(undefined);
  }
}

export interface FileVersion {
  commit: string;
  author: string;
  at: number;
  subject: string;
  change: LoggedChange['status'];
  /** The path at this commit. */
  gitPath: string;
  sha: string | null;
}

/**
 * The versions of a file, the newest first, also under its earlier names. This
 * does not use `git log --follow`: at the first commit of a file, that option
 * compares the file with all the files of the repo. Thus it also follows a note
 * to its template, and reads large files into memory.
 */
export async function fileVersions(
  repo: BareRepo,
  heads: readonly string[],
  gitPath: string,
  limit: number,
): Promise<FileVersion[]> {
  const versions: FileVersion[] = [];
  const merges = new Set<FileVersion>();
  let path = gitPath;
  for (let from = heads; from.length > 0 && versions.length < limit; ) {
    let first: LoggedCommit | null = null;
    const options = ['--no-renames', '--diff-merges=first-parent', `--max-count=${limit - versions.length}`];
    for await (const c of log(repo, from, options, path)) {
      const change = c.changes.find((x) => x.gitPath === path);
      if (!change) continue;
      const { commit, author, at, subject } = c;
      const version = { commit, author, at, subject, change: change.status, gitPath: path, sha: change.newSha };
      versions.push(version);
      if (c.merge) merges.add(version);
      first = c;
    }
    const added = versions.at(-1);
    if (!first?.parent || added?.change !== 'A') break;
    const old = (await repo.renames(first.parent, first.commit)).get(path.normalize('NFC'));
    if (!old) break;
    added.change = 'R';
    path = (await repo.gitPaths(first.parent, [old])).get(old)!;
    from = [first.parent];
  }
  // A merge that only brings a version of a different branch is not a version.
  return versions.filter((v, i) => !merges.has(v) || !versions.some((x, j) => j > i && x.sha === v.sha));
}
