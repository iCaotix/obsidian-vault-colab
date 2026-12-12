import { spawn } from 'node:child_process';
import { devNull } from 'node:os';
import { Readable } from 'node:stream';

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
 * Config every git the service runs gets, its children included (git passes
 * `-c` on). Above core.bigFileThreshold git never holds a blob whole: it
 * stores, packs and pushes it as a stream, without delta compression, which
 * gains nothing on pictures and video. Below it, a push holds a blob about
 * twice over to look for deltas. 1 MiB, as the plugin's inline limit: a
 * larger file sits whole in memory neither in Node nor in git.
 */
const CONFIG = ['-c', 'core.bigFileThreshold=1m'];

/**
 * Run git with a clean environment: no system or global config, no prompts.
 * The service's behaviour must not depend on whatever ~/.gitconfig the host has.
 */
export function git(args: readonly string[], opts: GitRunOptions = {}): Promise<GitResult> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', [...CONFIG, ...args], {
      cwd: opts.cwd,
      env: { ...baseEnv(), ...opts.env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    // First of all: out of file descriptors, spawn gives a child without
    // streams, and its 'error' without a listener would end the process.
    child.on('error', reject);
    if (!child.stdout) return;
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on('data', (d: Buffer) => out.push(d));
    child.stderr.on('data', (d: Buffer) => err.push(d));
    child.stdin.on('error', () => {
      // git may exit before reading all of stdin; the exit code reports the failure.
    });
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

/**
 * Run git and hand back its output as a stream, for content too large to
 * hold: a blob sent to a device. The stream errors when git fails, with its
 * stderr, so an answer cut short is never taken for a whole one.
 */
export function gitStream(args: readonly string[], opts: Pick<GitRunOptions, 'cwd'> = {}): Readable {
  const child = spawn('git', [...CONFIG, ...args], {
    cwd: opts.cwd,
    env: baseEnv(),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  // As in git(): a child that did not start may have no streams.
  const stdout: Readable = child.stdout ?? new Readable({ read() {} });
  child.on('error', (e) => stdout.destroy(e));
  // A reader hears of an error in its own way; one nobody reads any more must not end the process.
  stdout.on('error', () => {});
  if (!child.stdout) return stdout;
  const err: Buffer[] = [];
  child.stderr.on('data', (d: Buffer) => err.push(d));
  // 'close' comes after stdout ended; a failure then still reaches a reader that waits for it.
  child.on('close', (code) => {
    if (code === 0) return;
    const stderr = Buffer.concat(err).toString('utf8');
    stdout.destroy(new GitError(`git ${args[0] ?? ''} failed (${code}): ${stderr.trim()}`, code, '', stderr, args));
  });
  // A reader that stops before the end, such as a device that hung up, ends git too.
  stdout.on('close', () => {
    if (!stdout.readableEnded && child.exitCode === null) child.kill();
  });
  return stdout;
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
