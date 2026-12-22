import { spawn } from 'node:child_process';
import { devNull } from 'node:os';
import { PassThrough, type Readable } from 'node:stream';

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
 * Above core.bigFileThreshold, git never has a full blob in memory. It stores,
 * packs and pushes the blob as a stream, without delta compression. This
 * compression has no advantage for pictures and video. Below this size, a push
 * has a blob in memory more than one time to look for deltas. Git gives the `-c`
 * values to its child processes.
 *
 * The value is the same as the inline limit of the plugin. Thus a larger file is
 * never fully in memory, in Node or in git.
 */
export const BIG_FILE_BYTES = 1024 * 1024;
/** On macOS, git changes the paths in its arguments to NFC. The service must find a name in the form that Git has. */
const CONFIG = ['-c', `core.bigFileThreshold=${BIG_FILE_BYTES}`, '-c', 'core.precomposeUnicode=false'];

/** The environment is clean, because the ~/.gitconfig of the host must not change the operation of the service. */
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
 * The output of git as a stream, for content that is too large for the memory.
 * If git has an error, the stream also gives an error. Thus a reader never uses
 * an incomplete answer as a full one.
 */
export function gitStream(args: readonly string[], opts: Pick<GitRunOptions, 'cwd'> = {}): Readable {
  const child = spawn('git', [...CONFIG, ...args], {
    cwd: opts.cwd,
    env: baseEnv(),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const out = new PassThrough();
  child.on('error', (e) => out.destroy(e));
  // A reader gets an error from the stream. If there is no reader, an error must not end the process.
  out.on('error', () => {});
  // As in git(): a child that did not start can have no streams.
  if (!child.stdout) return out;
  const err: Buffer[] = [];
  child.stderr.on('data', (d: Buffer) => err.push(d));
  child.stdout.on('error', (e) => out.destroy(e));
  // The stream ends only after git ended without an error. The end of stdout comes before the exit code.
  child.stdout.pipe(out, { end: false });
  child.on('close', (code) => {
    if (code === 0) {
      out.end();
      return;
    }
    const stderr = Buffer.concat(err).toString('utf8');
    out.destroy(new GitError(`git ${args[0] ?? ''} error (${code}): ${stderr.trim()}`, code, '', stderr, args));
  });
  // If a reader stops before the end, for example when a device closes the connection, git also ends.
  out.on('close', () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  });
  return out;
}

function baseEnv(): Record<string, string> {
  const env: Record<string, string> = {
    LANG: 'C',
    LC_ALL: 'C',
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: devNull,
    // A note with the name ":magic.md" or "[draft] *.md" is exactly that file.
    GIT_LITERAL_PATHSPECS: '1',
  };
  if (process.env.PATH) env.PATH = process.env.PATH;
  if (process.env.HOME) env.HOME = process.env.HOME;
  return env;
}
