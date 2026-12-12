import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * How the service authenticates to one repo's host. A credential belongs to
 * the repo, never to whoever triggered the operation (design doc: Credentials).
 */
export type RepoAuth =
  /** Local paths and file:// remotes; used in tests. */
  | { kind: 'none' }
  | { kind: 'ssh'; privateKey: string; knownHosts: string }
  | { kind: 'https'; username: string; token: string };

/**
 * Run `fn` with the environment variables that make git use `auth`.
 *
 * SSH material is written to a private temp directory for the duration of the
 * call and removed afterwards, so no key lives on disk unencrypted between
 * operations. HTTPS tokens travel in GIT_CONFIG_* variables, which keeps them
 * out of the process list.
 *
 * Git uses the repo's own protocol and no other, and gives up on a host that
 * stops answering: an operation holds the repo's lock, and the nightly save
 * goes from repo to repo.
 */
export async function withAuth<T>(auth: RepoAuth, fn: (env: Record<string, string>) => Promise<T>): Promise<T> {
  if (auth.kind === 'none') return fn({});

  if (auth.kind === 'https') {
    const basic = Buffer.from(`${auth.username}:${auth.token}`).toString('base64');
    // No redirects: one could lead past the check of private hosts, and git
    // would send the token's header along to wherever it points.
    return fn({
      // Not only https: the tests serve plain HTTP. A repo's URL is always https:// (git/hosts.ts).
      GIT_ALLOW_PROTOCOL: 'http:https',
      GIT_CONFIG_COUNT: '4',
      GIT_CONFIG_KEY_0: 'http.extraHeader',
      GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}`,
      GIT_CONFIG_KEY_1: 'http.followRedirects',
      GIT_CONFIG_VALUE_1: 'false',
      // Less than a byte a second for two minutes; git hosts send a sign of life every few seconds.
      GIT_CONFIG_KEY_2: 'http.lowSpeedLimit',
      GIT_CONFIG_VALUE_2: '1',
      GIT_CONFIG_KEY_3: 'http.lowSpeedTime',
      GIT_CONFIG_VALUE_3: '120',
    });
  }

  const dir = await mkdtemp(join(tmpdir(), 'vault-colab-ssh-'));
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

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}
