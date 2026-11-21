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
 */
export async function withAuth<T>(auth: RepoAuth, fn: (env: Record<string, string>) => Promise<T>): Promise<T> {
  if (auth.kind === 'none') return fn({});

  if (auth.kind === 'https') {
    const basic = Buffer.from(`${auth.username}:${auth.token}`).toString('base64');
    return fn({
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'http.extraHeader',
      GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}`,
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
    ].join(' ');
    return await fn({ GIT_SSH_COMMAND: sshCommand });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}
