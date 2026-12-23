import type { Config } from '../config.ts';
import { badRequest, HttpError } from '../errors.ts';
import { allowedHosts, privateHostProblem, repoHost, repoUrlProblem } from '../git/hosts.ts';
import { generateDeployKey } from '../git/ssh.ts';
import { encryptSecret } from '../security.ts';

// docs/design/accounts.md, Connecting a repo, and security.md, Credentials.

/** This examines only the text of the URL. The verify step also examines the addresses of the host name. */
export async function checkHost(config: Config, authKind: 'ssh' | 'https' | 'none', url: string) {
  const bad = repoUrlProblem(url, authKind);
  if (bad) throw badRequest(bad);
  const host = repoHost(url, authKind);
  const problem = host && (await privateHostProblem(host, allowedHosts(config.privateGitHosts), null));
  if (problem) throw new HttpError(400, 'private_host', problem);
}

export async function credential(
  config: Config,
  authKind: 'ssh' | 'https' | 'none',
  b: { username?: string; token?: string },
) {
  if (authKind === 'none') {
    if (!config.allowLocalRemotes) throw badRequest('auth_kind none is only for local test remotes');
    return { secret: null, publicKey: null };
  }
  if (authKind === 'ssh') {
    const key = await generateDeployKey(`vault-collab@${config.publicHost}`);
    return { secret: encryptSecret(config.masterKey, key.privateKey), publicKey: key.publicKey };
  }
  if (!b.username || !b.token) throw badRequest('an HTTPS repo must have a username and a token');
  return {
    secret: encryptSecret(config.masterKey, JSON.stringify({ username: b.username, token: b.token })),
    publicKey: null,
  };
}

/** If the URL does not parse, returns the URL. */
export function origin(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return url;
  }
}
