import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import { parseSshTarget } from './ssh.ts';

// A repo URL makes the service connect to its host: ssh-keyscan, git over SSH
// or HTTPS. Hosts on private addresses (loopback, the LAN, link-local) are
// refused unless the admin lists them in VAULT_COLAB_PRIVATE_GIT_HOSTS, so an
// owner can't point the service at what only it reaches (TODO: P2).

const PRIVATE = new BlockList();
for (const [net, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  PRIVATE.addSubnet(net, prefix, 'ipv4');
}
for (const [net, prefix] of [
  ['::', 128],
  ['::1', 128],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
] as const) {
  PRIVATE.addSubnet(net, prefix, 'ipv6');
}

/** The hosts VAULT_COLAB_PRIVATE_GIT_HOSTS lets repos use: names, addresses and subnets. */
export interface AllowedHosts {
  names: Set<string>;
  addresses: BlockList;
}

/**
 * VAULT_COLAB_PRIVATE_GIT_HOSTS: entries separated by commas or spaces, each
 * a host name (`git.lan`), an address (`192.168.1.50`) or a subnet
 * (`192.168.1.0/24`). Throws on an entry that is none of these.
 */
export function allowedHosts(entries: readonly string[] = []): AllowedHosts {
  const allowed: AllowedHosts = { names: new Set(), addresses: new BlockList() };
  for (const raw of entries.flatMap((e) => e.split(/[\s,]+/)).filter(Boolean)) {
    const entry = raw.toLowerCase().replace(/^\[|\]$/g, '');
    const [net, prefix] = entry.split('/');
    const family = isIP(net ?? '');
    if (family !== 0 && prefix === undefined) {
      allowed.addresses.addAddress(entry, family === 4 ? 'ipv4' : 'ipv6');
    } else if (family !== 0 && /^\d+$/.test(prefix ?? '')) {
      allowed.addresses.addSubnet(net!, Number(prefix), family === 4 ? 'ipv4' : 'ipv6');
    } else if (/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/.test(entry)) {
      allowed.names.add(entry);
    } else {
      throw new Error(`VAULT_COLAB_PRIVATE_GIT_HOSTS: ${raw} is not a host name, an address or a subnet`);
    }
  }
  return allowed;
}

/** An address and its family; an IPv4 address written as IPv6 (::ffff:10.0.0.1) is that IPv4 address. */
function plain(address: string): [string, 'ipv4' | 'ipv6'] | null {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped?.[1] && isIP(mapped[1]) === 4) return [mapped[1], 'ipv4'];
  const family = isIP(address);
  if (family === 0) return null;
  return [address, family === 4 ? 'ipv4' : 'ipv6'];
}

/** Whether an address is loopback, private, link-local, unique local, multicast or unspecified. */
export function isPrivateAddress(address: string): boolean {
  const a = plain(address);
  return a !== null && PRIVATE.check(...a);
}

/** The host a repo URL connects to, for SSH and HTTPS repos; null for local test remotes. */
export function repoHost(url: string, authKind: 'ssh' | 'https' | 'none'): string | null {
  if (authKind === 'ssh') return parseSshTarget(url)?.host ?? null;
  if (authKind === 'https') {
    try {
      return new URL(url).hostname.replace(/^\[|\]$/g, '') || null;
    } catch {
      return null;
    }
  }
  return null;
}

export type Resolve = (host: string) => Promise<string[]>;

const resolveAll: Resolve = async (host) => (await lookup(host, { all: true })).map((a) => a.address);

/**
 * Why a repo's host is refused, or null when it may be used. Without
 * `resolve`, only what the URL itself says is checked: an address, or
 * `localhost`; with it, every address the name resolves to. A name that does
 * not resolve passes, since git then fails to reach it anyway.
 */
export async function privateHostProblem(
  host: string,
  allowed: AllowedHosts,
  resolve: Resolve | null = resolveAll,
): Promise<string | null> {
  const name = host.toLowerCase();
  if (allowed.names.has(name)) return null;
  let addresses: string[];
  if (isIP(name) !== 0) addresses = [name];
  else if (name === 'localhost' || name.endsWith('.localhost')) addresses = ['127.0.0.1'];
  else if (resolve) addresses = await resolve(name).catch(() => []);
  else addresses = [];
  for (const address of addresses) {
    const a = plain(address);
    if (!a || !PRIVATE.check(...a) || allowed.addresses.check(...a)) continue;
    const via = address === name ? '' : ` (${address})`;
    return `${host}${via} is a private address; the admin can allow it in VAULT_COLAB_PRIVATE_GIT_HOSTS`;
  }
  return null;
}
