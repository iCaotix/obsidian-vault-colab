import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { GitError, git } from './exec.ts';

// The .gitignore files of a repo (docs/design/gitignore.md). `git check-ignore`
// applies them. Thus each pattern has the same effect as in Git. The command
// needs the files in a folder. This folder is temporary, and contains only the
// .gitignore files and empty folders.

export const GITIGNORE = '.gitignore';

export const isGitignore = (path: string) => path === GITIGNORE || path.endsWith(`/${GITIGNORE}`);

/**
 * The paths that the rules ignore. `rules` contains the text of each .gitignore
 * by its path. For a .gitignore, the answer is that of its folder: if a
 * .gitignore ignores itself, the other devices must still know its rules.
 */
export async function ignoredPaths(
  gitDir: string,
  rules: ReadonlyMap<string, string>,
  paths: readonly string[],
): Promise<Set<string>> {
  if (rules.size === 0 || paths.length === 0) return new Set();
  const dir = await mkdtemp(join(tmpdir(), 'vault-collab-ignore-'));
  // The names come from the repo and from devices. A name that the disk does not accept has no effect.
  const quietly = (work: Promise<unknown>) => work.catch(() => undefined);
  try {
    for (const [path, text] of rules) {
      await quietly(mkdir(dirname(join(dir, path)), { recursive: true }));
      await quietly(writeFile(join(dir, path), text));
    }
    /** The path for which Git answers, by the path of the caller. */
    const asked = new Map<string, string>();
    for (const path of paths) {
      if (path === GITIGNORE) continue;
      const folder = isGitignore(path) ? dirname(path) : null;
      // Git must see that this path is a folder, for a pattern with a slash at its end.
      if (folder) await quietly(mkdir(join(dir, folder), { recursive: true }));
      asked.set(path, folder ?? path);
    }
    const ignored = await checkIgnore(gitDir, dir, new Set(asked.values()));
    return new Set([...asked].filter(([, path]) => ignored.has(path)).map(([path]) => path));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function checkIgnore(gitDir: string, dir: string, paths: ReadonlySet<string>): Promise<Set<string>> {
  if (paths.size === 0) return new Set();
  const args = [
    // Letter case has no effect, as in the ignore lists, and as in Git on macOS and Windows.
    ...['-c', 'core.ignoreCase=true'],
    `--git-dir=${gitDir}`,
    `--work-tree=${dir}`,
    ...['check-ignore', '--no-index', '-z', '--stdin'],
  ];
  // This command does not accept literal paths. With "./", a name such as ":idea.md" is a usual path.
  const input = [...paths].map((path) => `./${path}\0`).join('');
  try {
    const { stdout } = await git(args, { cwd: dir, input, env: { GIT_LITERAL_PATHSPECS: '0' } });
    return new Set(
      stdout
        .toString('utf8')
        .split('\0')
        .filter(Boolean)
        .map((path) => path.slice(2)),
    );
  } catch (e) {
    // The exit code for no ignored path.
    if (e instanceof GitError && e.code === 1) return new Set();
    throw e;
  }
}
