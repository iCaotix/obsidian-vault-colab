import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { conflict } from '../errors.ts';
import { GitError, git } from './exec.ts';

// The .gitignore files of a repo (docs/design/gitignore.md). `git check-ignore`
// applies them. Thus each pattern has the same effect as in Git. The command
// needs the files in a folder. This folder is temporary, and contains only the
// .gitignore files and empty folders.

export const GITIGNORE = '.gitignore';

export const isGitignore = (path: string) => path === GITIGNORE || path.endsWith(`/${GITIGNORE}`);

/**
 * The limits of one check, because the temporary folder is in the memory of the
 * container. The time of `git check-ignore` increases with the size of the rules.
 */
const MAX_RULE_FILES = 1000;
const MAX_RULE_BYTES = 256 * 1024;
const MAX_FOLDERS = 5000;

/**
 * An error, and not a check with fewer rules: without a rule, a file that must
 * stay on the device goes into the repo.
 */
const tooLarge = (what: string) => conflict('gitignore_too_large', `the .gitignore files of the repo have ${what}`);

/** Call this before the content of the files is read. */
export function requireSmallRules(files: readonly { size: number }[]): void {
  if (files.length > MAX_RULE_FILES) throw tooLarge(`a maximum number of ${MAX_RULE_FILES}`);
  const bytes = files.reduce((sum, f) => sum + f.size, 0);
  if (bytes > MAX_RULE_BYTES) throw tooLarge(`a maximum size of ${MAX_RULE_BYTES / 1024} KiB together`);
}

/** The folders of these files, with all the folders above them. */
function foldersOf(files: Iterable<string>): Set<string> {
  const folders = new Set<string>();
  for (const file of files) {
    for (let folder = dirname(file); folder !== '.' && !folders.has(folder); folder = dirname(folder)) {
      folders.add(folder);
      if (folders.size > MAX_FOLDERS) throw tooLarge(`a maximum number of ${MAX_FOLDERS} folders`);
    }
  }
  return folders;
}

/** The errors for a name that the disk does not accept. */
const NAME_ERRORS = new Set(['EEXIST', 'EILSEQ', 'EINVAL', 'EISDIR', 'ENAMETOOLONG', 'ENOENT', 'ENOTDIR']);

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
  const folders = foldersOf([...rules.keys(), ...paths.filter(isGitignore)]);
  const dir = await mkdtemp(join(tmpdir(), 'vault-collab-ignore-'));
  // The names come from the repo and from devices. A name that the disk does not
  // accept has no effect. All other errors, for example a full disk, end the check.
  const quietly = (work: Promise<unknown>) =>
    work.catch((e: NodeJS.ErrnoException) => {
      if (!NAME_ERRORS.has(e.code ?? '')) throw e;
    });
  try {
    // Git must see that an asked path is a folder, for a pattern with a slash at its end.
    for (const folder of folders) await quietly(mkdir(join(dir, folder), { recursive: true }));
    for (const [path, text] of rules) await quietly(writeFile(join(dir, path), text));
    /** The path for which Git answers, by the path of the caller. */
    const asked = new Map<string, string>();
    for (const path of paths) {
      if (path === GITIGNORE) continue;
      asked.set(path, isGitignore(path) ? dirname(path) : path);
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
