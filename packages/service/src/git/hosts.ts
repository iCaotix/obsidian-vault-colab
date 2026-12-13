import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import { embeddedIpv4 } from '../addresses.ts';
import { parseSshTarget } from './ssh.ts';

// The URL of a repo makes the service connect to its host, through ssh-keyscan
// or through git with SSH or HTTPS. The service rejects hosts on private
// addresses (loopback, the LAN, link-local). The admin can permit them in
// VAULT_COLAB_PRIVATE_GIT_HOSTS. Thus an owner cannot connect the service to
// hosts to which only the service has access (TODO: P2).

const PRIVATE = new BlockList();
for (const [net, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  PRIVATE.addSubnet(net, prefix, 'ipv4');
}
for (const [net, prefix] of [
  // Loopback, unspecified and the old IPv4-compatible addresses, and 6to4, which contains an IPv4 address.
  ['::', 96],
  ['2002::', 16],
  ['fc00::', 7],
  ['fe80::', 10],
  ['fec0::', 10],
  ['ff00::', 8],
] as const) {
  PRIVATE.addSubnet(net, prefix, 'ipv6');
}

/** The hosts in VAULT_COLAB_PRIVATE_GIT_HOSTS that repos can use: names, addresses and subnets. */
export interface AllowedHosts {
  names: Set<string>;
  addresses: BlockList;
}

/**
 * VAULT_COLAB_PRIVATE_GIT_HOSTS: entries with commas or spaces between them.
 * Each entry is a host name (`git.lan`), an address (`192.168.1.50`) or a
 * subnet (`192.168.1.0/24`). Throws if an entry is not one of these.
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

/**
 * An address and its family. If an IPv6 address represents an IPv4 address
 * (::ffff:10.0.0.1), the result is that IPv4 address.
 */
function plain(address: string): [string, 'ipv4' | 'ipv6'] | null {
  const v4 = embeddedIpv4(address);
  if (v4) return [v4, 'ipv4'];
  const family = isIP(address);
  if (family === 0) return null;
  return [address, family === 4 ? 'ipv4' : 'ipv6'];
}

/** True if an address is loopback, private, link-local, unique local, multicast or unspecified. */
export function isPrivateAddress(address: string): boolean {
  const a = plain(address);
  return a !== null && PRIVATE.check(...a);
}

/** The host to which a repo URL connects, for SSH and HTTPS repos. Null for local test remotes. */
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

/**
 * The reason to reject a repo URL for all hosts, or null. Git and this service
 * must read the same host from the URL. In `https://a\\@10.0.0.1/`, a URL
 * parser finds `a`, but git connects to 10.0.0.1. A password in an HTTPS URL is
 * stored without encryption, and co-owners and the audit log show it.
 */
export function repoUrlProblem(url: string, authKind: 'ssh' | 'https' | 'none'): string | null {
  if (authKind === 'none') return null;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: the pattern must find these characters
  if (/[\\\s\x00-\x1f\x7f]/.test(url)) return 'a repo URL must not contain spaces, backslashes or control characters';
  if (authKind === 'ssh') {
    return parseSshTarget(url) ? null : 'an SSH repo must have a URL of the form ssh:// or user@host:path';
  }
  if (!url.startsWith('https://') || !URL.canParse(url)) return 'an HTTPS repo must have an https:// URL';
  const u = new URL(url);
  if (u.username || u.password || url.slice('https://'.length).split('/')[0]!.includes('@')) {
    return 'enter the username and the token in their own fields, not in the URL';
  }
  return u.search || u.hash || /[?#]/.test(url) ? 'a repo URL must not contain ? or #' : null;
}

export type Resolve = (host: string) => Promise<string[]>;

const resolveAll: Resolve = async (host) => (await lookup(host, { all: true })).map((a) => a.address);

/**
 * The reason to reject the host of a repo, or null if a repo can use it.
 * Without `resolve`, this examines only the text of the URL: an address, or
 * `localhost`. With `resolve`, it examines all the addresses of the host name.
 * A name without an address is accepted, because git then cannot connect to it.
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
    return `${host}${via} is a private address. The admin can permit it in VAULT_COLAB_PRIVATE_GIT_HOSTS`;
  }
  return null;
}
