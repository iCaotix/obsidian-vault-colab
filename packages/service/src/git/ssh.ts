import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { isIP } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

export interface DeployKey {
  /** OpenSSH private key. */
  privateKey: string;
  /** One line, as hosts expect it in their deploy key form. */
  publicKey: string;
}

/** Generate an Ed25519 key pair with ssh-keygen, in OpenSSH format. */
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
 * The host and port an SSH clone URL connects to: `ssh://[user@]host[:port]/path`
 * or the scp-like `[user@]host:path`. Null for anything else (HTTPS, local
 * paths), and for a user or host that starts with `-`, which ssh-keyscan and
 * ssh would read as an option; git refuses those too.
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
  // Not `ext::…` or any other `helper::address`, which git hands to a program of that name.
  // scp-like, the host in brackets when it has colons: `[::1]:path`, `[host:2222]:path`.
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
 * Fetch a host's SSH keys with ssh-keyscan, as known_hosts lines. This is the
 * pin: later connections refuse any other key (design doc: Credentials).
 */
export async function scanHostKeys(target: SshTarget): Promise<string> {
  const { stdout } = await run('ssh-keyscan', ['-T', '10', '-p', String(target.port), '--', target.host], {
    timeout: 20_000,
  });
  const lines = stdout
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '' && !l.startsWith('#'));
  if (lines.length === 0) throw new Error(`no SSH host keys from ${target.host}:${target.port}`);
  return `${lines.join('\n')}\n`;
}
