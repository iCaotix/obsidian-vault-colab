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
 * The config of all the git processes that the service starts, and of their
 * child processes (git gives them the `-c` values). Above
 * core.bigFileThreshold, git never has a full blob in memory. It stores, packs
 * and pushes the blob as a stream, without delta compression. This compression
 * has no advantage for pictures and video. Below this size, a push has a blob
 * in memory approximately two times to look for deltas.
 *
 * The value is 1 MiB, the same as the inline limit of the plugin. Thus a larger
 * file is never fully in memory, in Node or in git.
 */
const CONFIG = ['-c', 'core.bigFileThreshold=1m'];

/**
 * Runs git with a clean environment: no system config, no global config, no
 * prompts. The ~/.gitconfig of the host must not change the operation of the
 * service.
 */
export function git(args: readonly string[], opts: GitRunOptions = {}): Promise<GitResult> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', [...CONFIG, ...args], {
      cwd: opts.cwd,
      env: { ...baseEnv(), ...opts.env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    // This must be first. If there are no more file descriptors, spawn gives a
    // child without streams. Without a listener, its 'error' event ends the
    // process.
    child.on('error', reject);
    if (!child.stdout) return;
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on('data', (d: Buffer) => out.push(d));
    child.stderr.on('data', (d: Buffer) => err.push(d));
    child.stdin.on('error', () => {
      // git can exit before it reads all of stdin. The exit code then shows the error.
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
            `git ${first} error (${code}): ${stderr.trim() || stdout.toString('utf8').trim()}`,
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
 * Runs git and returns its output as a stream. This is for content that is too
 * large for the memory, for example a blob that goes to a device. If git has an
 * error, the stream also gives an error, with the stderr of git. Thus a reader
 * never uses an incomplete answer as a full one.
 */
export function gitStream(args: readonly string[], opts: Pick<GitRunOptions, 'cwd'> = {}): Readable {
  const child = spawn('git', [...CONFIG, ...args], {
    cwd: opts.cwd,
    env: baseEnv(),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  // As in git(): a child that did not start can have no streams.
  const stdout: Readable = child.stdout ?? new Readable({ read() {} });
  child.on('error', (e) => stdout.destroy(e));
  // A reader gets an error from the stream. If there is no reader, an error must not end the process.
  stdout.on('error', () => {});
  if (!child.stdout) return stdout;
  const err: Buffer[] = [];
  child.stderr.on('data', (d: Buffer) => err.push(d));
  // 'close' comes after the end of stdout. Thus a reader that waits for an error still gets it.
  child.on('close', (code) => {
    if (code === 0) return;
    const stderr = Buffer.concat(err).toString('utf8');
    stdout.destroy(new GitError(`git ${args[0] ?? ''} error (${code}): ${stderr.trim()}`, code, '', stderr, args));
  });
  // If a reader stops before the end, git also ends. For example, this occurs when a device closes the connection.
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
    // Paths after `--` are file names, never pathspecs. A note with the name
    // ":magic.md" or "[draft] *.md" is exactly that file.
    GIT_LITERAL_PATHSPECS: '1',
  };
  if (process.env.PATH) env.PATH = process.env.PATH;
  if (process.env.HOME) env.HOME = process.env.HOME;
  return env;
}
