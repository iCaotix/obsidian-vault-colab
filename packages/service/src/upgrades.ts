import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { limitKey } from './addresses.ts';

// WebSockets on the service's own port: Hono's node-server answers HTTP, and
// the server's upgrade requests go by path to the live documents (/live) or
// the events (/events). Any other path gets 404.

export type UpgradeHandler = (req: IncomingMessage, socket: Duplex, head: Buffer) => void;

/** The parts of a Node server this needs: its upgrade requests. */
export interface UpgradeSource {
  on(event: 'upgrade', listener: (req: IncomingMessage, socket: Duplex, head: Buffer) => void): unknown;
}

/**
 * A client's address, as the limits count it (limitKey): the last X-Forwarded-For entry behind a proxy that sets
 * it (VAULT_COLAB_TRUST_PROXY; Caddy replaces the header from untrusted
 * clients, so its last entry is the client), else the connection's own.
 */
export function clientAddressOf(
  forwardedFor: string | undefined,
  remote: string | undefined,
  trustProxy: boolean,
): string {
  if (trustProxy) {
    const last = forwardedFor?.split(',').pop()?.trim();
    if (last) return limitKey(last);
  }
  return remote ? limitKey(remote) : 'unknown';
}

/**
 * The path of an upgrade request's target, without its query, or null when
 * it is not a plain path (`http://…`, `//…`, `*`) or no URL can be made of it.
 * Never throws.
 */
export function upgradePath(target: string | undefined): string | null {
  // `//host/path` would resolve to another host's path.
  if (!target?.startsWith('/') || target.startsWith('//')) return null;
  const end = target.search(/[?#]/);
  const path = end === -1 ? target : target.slice(0, end);
  try {
    return new URL(path, 'http://localhost').pathname;
  } catch {
    return null;
  }
}

export interface UpgradeLimit {
  /** Most WebSockets open at once from one client address, logged in or not. */
  perAddress: number;
  trustProxy: boolean;
}

/** The service's limit: far above a household's devices, at one socket each for /events and /live. */
export const UPGRADE_LIMIT_PER_ADDRESS = 100;

/**
 * Route upgrades by path. With `limit`, a client address gets at most so many
 * WebSockets at once: one that has not logged in yet costs the service
 * memory until its 10 seconds are up, and the per-user limits start only
 * after login. Past the limit an upgrade is answered 429.
 */
export function routeUpgrades(
  server: UpgradeSource,
  routes: Record<string, UpgradeHandler>,
  limit?: UpgradeLimit,
): void {
  const open = new Map<string, number>();
  server.on('upgrade', (req, socket, head) => {
    // Node takes its own error listener off a socket it hands over, and an
    // 'error' nobody listens to ends the process: a client that resets the
    // connection before its answer would be enough. The socket closes by itself.
    socket.on('error', () => {});
    // Nothing catches a throw in this listener either: `new URL` throws for a
    // target such as `//`.
    const path = upgradePath(req.url);
    const route = path !== null && Object.hasOwn(routes, path) ? routes[path] : undefined;
    if (!route) {
      refuse(socket, '404 Not Found');
      return;
    }
    if (limit) {
      const forwarded = req.headers['x-forwarded-for'];
      const address = clientAddressOf(
        Array.isArray(forwarded) ? forwarded.join(',') : forwarded,
        req.socket?.remoteAddress,
        limit.trustProxy,
      );
      const count = open.get(address) ?? 0;
      if (count >= limit.perAddress) {
        refuse(socket, '429 Too Many Requests');
        return;
      }
      open.set(address, count + 1);
      socket.once('close', () => {
        const left = (open.get(address) ?? 1) - 1;
        if (left > 0) open.set(address, left);
        else open.delete(address);
      });
    }
    try {
      route(req, socket, head);
    } catch (e) {
      console.error(`upgrade to ${path} failed:`, e);
      socket.destroy();
    }
  });
}

/** Answer an upgrade without one, and close: a client that keeps its side open must not keep the socket. */
function refuse(socket: Duplex, status: string): void {
  socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`, () => socket.destroy());
}
