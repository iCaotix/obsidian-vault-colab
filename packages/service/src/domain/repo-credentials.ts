import type { Config } from '../config.ts';
import { badRequest, HttpError } from '../errors.ts';
import { allowedHosts, privateHostProblem, repoHost } from '../git/hosts.ts';
import { generateDeployKey, parseSshTarget } from '../git/ssh.ts';
import { encryptSecret } from '../security.ts';

// A repo's access to its host (design doc: Connecting a repo, Credentials):
// the hosts it may reach, and the credential the service keeps for it,
// encrypted under the master key.

/**
 * Refuse a repo URL whose host is a private address, as far as the URL
 * itself says; verify checks what the name resolves to as well.
 */
export async function checkHost(config: Config, authKind: 'ssh' | 'https' | 'none', url: string) {
  const host = repoHost(url, authKind);
  const problem = host && (await privateHostProblem(host, allowedHosts(config.privateGitHosts), null));
  if (problem) throw new HttpError(400, 'private_host', problem);
}

export async function credential(
  config: Config,
  authKind: 'ssh' | 'https' | 'none',
  url: string,
  b: { username?: string; token?: string },
) {
  if (authKind === 'none') {
    if (!config.allowLocalRemotes) throw badRequest('auth_kind none is only for local test remotes');
    return { secret: null, publicKey: null };
  }
  if (authKind === 'ssh') {
    if (!parseSshTarget(url)) throw badRequest('an SSH repo needs an ssh:// or user@host:path URL');
    const key = await generateDeployKey(`vault-colab@${config.publicHost}`);
    return { secret: encryptSecret(config.masterKey, key.privateKey), publicKey: key.publicKey };
  }
  if (!url.startsWith('https://')) throw badRequest('an HTTPS repo needs an https:// URL');
  if (!b.username || !b.token) throw badRequest('an HTTPS repo needs username and token');
  return {
    secret: encryptSecret(config.masterKey, JSON.stringify({ username: b.username, token: b.token })),
    publicKey: null,
  };
}

/** Scheme, host and port of a URL; the URL itself when it does not parse. */
export function origin(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return url;
  }
}
