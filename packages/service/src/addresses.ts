import { isIP } from 'node:net';

// What two places need to know of an IP address beyond its text: whether it
// stands for another one (git/hosts.ts), and whose it is (upgrades.ts).

/** An IPv6 address as its eight groups; null for anything else. */
function groups(address: string): number[] | null {
  const bare = address.replace(/%.*$/, '');
  if (isIP(bare) !== 6) return null;
  // The last 32 bits may be written as an IPv4 address.
  const hex = bare.replace(/(\d+)\.(\d+)\.(\d+)\.(\d+)$/, (_, ...n: string[]) => {
    const [a, b, c, d] = n.slice(0, 4).map(Number) as [number, number, number, number];
    return `${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  });
  const [head, tail] = hex.split('::') as [string, string | undefined];
  const parse = (part: string) => (part === '' ? [] : part.split(':').map((g) => Number.parseInt(g, 16)));
  const [start, end] = [parse(head), parse(tail ?? '')];
  return [...start, ...new Array<number>(8 - start.length - end.length).fill(0), ...end];
}

/** The IPv4 address an IPv6 one stands for: mapped (`::ffff:…`) or through NAT64 (`64:ff9b::…`); null for any other. */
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
 * Whom a limit per client address counts: an IPv4 address, or the /64 network
 * of an IPv6 one. One connection gets a whole /64 at least, so a limit per
 * IPv6 address would be none.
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
