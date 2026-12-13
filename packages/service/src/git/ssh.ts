import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { isIP } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

export interface DeployKey {
  /** The OpenSSH private key. */
  privateKey: string;
  /** One line, in the format for the deploy key form of a host. */
  publicKey: string;
}

/** Makes an Ed25519 key pair with ssh-keygen, in OpenSSH format. */
export async function generateDeployKey(comment: string): Promise<DeployKey> {
  const dir = await mkdtemp(join(tmpdir(), 'vault-colab-keygen-'));
  try {
    const file = join(dir, 'key');
    await run('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', comment, '-f', file]);
    const [privateKey, publicKey] = await Promise.all([readFile(file, 'utf8'), readFile(`${file}.pub`, 'utf8')]);
    return { privateKey, publicKey: publicKey.trim() };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export interface SshTarget {
  host: string;
  port: number;
}

/**
 * The host and the port of an SSH clone URL: `ssh://[user@]host[:port]/path`,
 * or `[user@]host:path` as in scp. Null for all other URLs (HTTPS, local
 * paths). Also null for a user or a host that starts with `-`, because
 * ssh-keyscan and ssh read it as an option. Git also rejects those.
 */
export function parseSshTarget(url: string): SshTarget | null {
  if (url.startsWith('ssh://')) {
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      return null;
    }
    const host = u.hostname.replace(/^\[|\]$/g, '');
    if (host === '' || host.startsWith('-') || decodeURIComponent(u.username).startsWith('-')) return null;
    return { host, port: u.port ? Number(u.port) : 22 };
  }
  // Not `ext::…` or a different `helper::address`, which git gives to a program
  // with that name. In the scp form, a host that contains colons is in
  // brackets: `[::1]:path`, `[host:2222]:path`.
  const scp = /^(?:([^@/[\]]+)@)?(?:\[([^\]]+)\]|([^:/[\]]+)):(?![/:])/.exec(url);
  if (!scp || scp[1]?.startsWith('-')) return null;
  let host = scp[3] ?? '';
  let port = 22;
  if (scp[2] !== undefined) {
    const hostPort = /^([^:]+):(\d+)$/.exec(scp[2]);
    if (isIP(scp[2]) === 6) host = scp[2];
    else if (hostPort?.[1]) [host, port] = [hostPort[1], Number(hostPort[2])];
    else return null;
  }
  if (host === '' || host.startsWith('-')) return null;
  return { host, port };
}

/**
 * Gets the SSH keys of a host with ssh-keyscan, as known_hosts lines. These
 * keys are recorded, and later connections reject all other keys (design doc:
 * Credentials).
 */
export async function scanHostKeys(target: SshTarget): Promise<string> {
  const { stdout } = await run('ssh-keyscan', ['-T', '10', '-p', String(target.port), '--', target.host], {
    timeout: 20_000,
  });
  const lines = stdout
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '' && !l.startsWith('#'));
  if (lines.length === 0) throw new Error(`there are no SSH host keys from ${target.host}:${target.port}`);
  return `${lines.join('\n')}\n`;
}
