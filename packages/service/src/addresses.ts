import { isIP } from 'node:net';

// Functions for IP addresses that two files use: to find the address that a
// different one represents (git/hosts.ts), and to find the client of an address
// (upgrades.ts).

/** An IPv6 address as its eight groups. Null for all other text. */
function groups(address: string): number[] | null {
  const bare = address.replace(/%.*$/, '');
  if (isIP(bare) !== 6) return null;
  // The last 32 bits can have the form of an IPv4 address.
  const hex = bare.replace(/(\d+)\.(\d+)\.(\d+)\.(\d+)$/, (_, ...n: string[]) => {
    const [a, b, c, d] = n.slice(0, 4).map(Number) as [number, number, number, number];
    return `${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  });
  const [head, tail] = hex.split('::') as [string, string | undefined];
  const parse = (part: string) => (part === '' ? [] : part.split(':').map((g) => Number.parseInt(g, 16)));
  const [start, end] = [parse(head), parse(tail ?? '')];
  return [...start, ...new Array<number>(8 - start.length - end.length).fill(0), ...end];
}

/**
 * The IPv4 address that an IPv6 address represents: mapped (`::ffff:…`) or
 * through NAT64 (`64:ff9b::…`). Null for all other addresses.
 */
export function embeddedIpv4(address: string): string | null {
  const g = groups(address);
  if (!g) return null;
  const prefix = g
    .slice(0, 6)
    .map((n) => n.toString(16))
    .join(':');
  if (prefix !== '0:0:0:0:0:ffff' && prefix !== '64:ff9b:0:0:0:0') return null;
  return [g[6]! >> 8, g[6]! & 255, g[7]! >> 8, g[7]! & 255].join('.');
}

/**
 * The key for a limit on each client address: an IPv4 address, or the /64
 * network of an IPv6 address. One connection gets a full /64 or more. Thus a
 * limit for each IPv6 address has no effect.
 */
export function limitKey(address: string): string {
  const v4 = embeddedIpv4(address);
  if (v4) return v4;
  const g = groups(address);
  return g
    ? `${g
        .slice(0, 4)
        .map((n) => n.toString(16))
        .join(':')}::/64`
    : address;
}
