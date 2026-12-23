import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { git } from '../src/git/exec.ts';

const person = { GIT_AUTHOR_NAME: 'O', GIT_AUTHOR_EMAIL: 'o@x', GIT_COMMITTER_NAME: 'O', GIT_COMMITTER_EMAIL: 'o@x' };

/**
 * Makes a commit on `ref` in a bare repo, without a checkout. Thus the paths can
 * be different only in letter case or in their form of Unicode, which the disk of
 * a Mac cannot hold. Null deletes a file. `authorDate` is in milliseconds. Returns the commit.
 */
export async function commitTo(
  repo: string,
  ref: string,
  files: Iterable<readonly [path: string, text: string | null]>,
  parent = ref,
  authorDate = Date.now(),
): Promise<string> {
  const env = {
    ...person,
    GIT_AUTHOR_DATE: new Date(authorDate).toISOString(),
    GIT_INDEX_FILE: join(repo, `test-index-${randomUUID()}`),
  };
  const run = async (args: string[], input?: string) =>
    (await git(args, { cwd: repo, env, ...(input === undefined ? {} : { input }) })).stdout.toString().trim();
  await run(['read-tree', parent]);
  const blobs = new Map<string, string>();
  let info = '';
  for (const [path, text] of files) {
    if (text !== null && !blobs.has(text)) blobs.set(text, await run(['hash-object', '-w', '--stdin'], text));
    info += text === null ? `0 ${'0'.repeat(40)}\t${path}\0` : `100644 ${blobs.get(text)}\t${path}\0`;
  }
  await run(['update-index', '-z', '--index-info'], info);
  const commit = await run(['commit-tree', await run(['write-tree']), '-p', parent, '-m', 'outside']);
  await run(['update-ref', ref, commit]);
  return commit;
}

/** The paths of a commit as Git has them. */
export async function rawPaths(repo: string, ref: string): Promise<string[]> {
  const { stdout } = await git(['ls-tree', '-r', '-z', '--name-only', '--full-tree', ref], { cwd: repo });
  return stdout.toString('utf8').split('\0').filter(Boolean).sort();
}
