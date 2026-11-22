import { spawn } from 'node:child_process';
import { devNull } from 'node:os';

export class GitError extends Error {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly args: readonly string[];

  constructor(message: string, code: number | null, stdout: string, stderr: string, args: readonly string[]) {
    super(message);
    this.name = 'GitError';
    this.code = code;
    this.stdout = stdout;
    this.stderr = stderr;
    this.args = args;
  }
}

export interface GitRunOptions {
  cwd?: string;
  env?: Record<string, string>;
  input?: Uint8Array | string;
}

export interface GitResult {
  stdout: Buffer;
  stderr: string;
}

/**
 * Run git with a clean environment: no system or global config, no prompts.
 * The service's behaviour must not depend on whatever ~/.gitconfig the host has.
 */
export function git(args: readonly string[], opts: GitRunOptions = {}): Promise<GitResult> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, {
      cwd: opts.cwd,
      env: { ...baseEnv(), ...opts.env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on('data', (d: Buffer) => out.push(d));
    child.stderr.on('data', (d: Buffer) => err.push(d));
    child.stdin.on('error', () => {
      // git may exit before reading all of stdin; the exit code reports the failure.
    });
    child.on('error', reject);
    child.on('close', (code) => {
      const stdout = Buffer.concat(out);
      const stderr = Buffer.concat(err).toString('utf8');
      if (code === 0) {
        resolve({ stdout, stderr });
      } else {
        const first = args[0] ?? '';
        reject(
          new GitError(
            `git ${first} failed (${code}): ${stderr.trim() || stdout.toString('utf8').trim()}`,
            code,
            stdout.toString('utf8'),
            stderr,
            args,
          ),
        );
      }
    });
    if (opts.input !== undefined) child.stdin.end(opts.input);
    else child.stdin.end();
  });
}

function baseEnv(): Record<string, string> {
  const env: Record<string, string> = {
    LANG: 'C',
    LC_ALL: 'C',
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: devNull,
    // Paths after `--` are file names, never pathspecs: a note named
    // ":magic.md" or "[draft] *.md" means exactly that file.
    GIT_LITERAL_PATHSPECS: '1',
  };
  if (process.env.PATH) env.PATH = process.env.PATH;
  if (process.env.HOME) env.HOME = process.env.HOME;
  return env;
}
