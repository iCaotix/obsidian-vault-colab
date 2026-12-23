import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

/**
 * A credential belongs to the repo, never to the user who started the operation
 * (docs/design/security.md, Credentials).
 */
export type RepoAuth =
  /** Local paths and file:// remotes, for tests. */
  | { kind: 'none' }
  | { kind: 'ssh'; privateKey: string; knownHosts: string }
  | { kind: 'https'; username: string; token: string };

/**
 * Runs `fn` with the environment variables that make git use `auth`.
 *
 * The SSH data is in a private temporary folder only during the call. Thus there
 * is no key without encryption on the disk between operations. HTTPS tokens are
 * in GIT_CONFIG_* variables. Thus they are not in the process list.
 *
 * Git stops if a host does not answer. This is necessary because an operation has
 * the lock of the repo, and the nightly save goes from repo to repo.
 */
export async function withAuth<T>(auth: RepoAuth, fn: (env: Record<string, string>) => Promise<T>): Promise<T> {
  if (auth.kind === 'none') return fn({});

  if (auth.kind === 'https') {
    const basic = Buffer.from(`${auth.username}:${auth.token}`).toString('base64');
    // Do not follow redirects. A redirect can go to a private host without a
    // check, and git then also sends the header with the token there.
    return fn({
      // This also includes http, because the tests use plain HTTP. The URL of a repo is always https:// (git/hosts.ts).
      GIT_ALLOW_PROTOCOL: 'http:https',
      GIT_CONFIG_COUNT: '4',
      GIT_CONFIG_KEY_0: 'http.extraHeader',
      GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}`,
      GIT_CONFIG_KEY_1: 'http.followRedirects',
      GIT_CONFIG_VALUE_1: 'false',
      // In bytes for each second, for two minutes. Git hosts send a keep-alive
      // message at intervals of some seconds.
      GIT_CONFIG_KEY_2: 'http.lowSpeedLimit',
      GIT_CONFIG_VALUE_2: '1',
      GIT_CONFIG_KEY_3: 'http.lowSpeedTime',
      GIT_CONFIG_VALUE_3: '120',
    });
  }

  const dir = await mkdtemp(join(tmpdir(), 'vault-collab-ssh-'));
  try {
    const keyFile = join(dir, 'key');
    const knownHostsFile = join(dir, 'known_hosts');
    const key = auth.privateKey.endsWith('\n') ? auth.privateKey : `${auth.privateKey}\n`;
    await writeFile(keyFile, key, { mode: 0o600 });
    await writeFile(knownHostsFile, auth.knownHosts, { mode: 0o600 });
    const sshCommand = [
      'ssh',
      '-F',
      '/dev/null',
      '-i',
      shellQuote(keyFile),
      '-o',
      'IdentitiesOnly=yes',
      '-o',
      'IdentityAgent=none',
      '-o',
      'BatchMode=yes',
      '-o',
      'StrictHostKeyChecking=yes',
      '-o',
      `UserKnownHostsFile=${shellQuote(knownHostsFile)}`,
      '-o',
      'GlobalKnownHostsFile=/dev/null',
      '-o',
      'ConnectTimeout=30',
      '-o',
      'ServerAliveInterval=30',
      '-o',
      'ServerAliveCountMax=4',
    ].join(' ');
    return await fn({ GIT_ALLOW_PROTOCOL: 'ssh', GIT_SSH_COMMAND: sshCommand });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Runs ssh with the deploy key of the repo, for example for git-lfs-authenticate. Returns the output. */
export async function runSsh(auth: RepoAuth, args: readonly string[]): Promise<string> {
  if (auth.kind !== 'ssh') throw new Error('the repo does not use SSH');
  return withAuth(auth, async (env) => {
    const { stdout } = await promisify(execFile)('sh', ['-c', `${env.GIT_SSH_COMMAND} "$@"`, 'ssh', ...args], {
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
      timeout: 60_000,
    });
    return stdout;
  });
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}
