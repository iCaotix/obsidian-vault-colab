import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';

// WebSockets on the service's own port: Hono's node-server answers HTTP, and
// the server's upgrade requests go by path to the live documents (/live) or
// the events (/events). Any other path gets 404.

export type UpgradeHandler = (req: IncomingMessage, socket: Duplex, head: Buffer) => void;

/** The parts of a Node server this needs: its upgrade requests. */
export interface UpgradeSource {
  on(event: 'upgrade', listener: (req: IncomingMessage, socket: Duplex, head: Buffer) => void): unknown;
}

/**
 * A client's address: the last X-Forwarded-For entry behind a proxy that sets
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
    if (last) return last;
  }
  return remote ?? 'unknown';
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
    const path = new URL(req.url ?? '/', 'http://localhost').pathname;
    const route = Object.hasOwn(routes, path) ? routes[path] : undefined;
    if (!route) {
      socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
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
        socket.end('HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
        return;
      }
      open.set(address, count + 1);
      socket.once('close', () => {
        const left = (open.get(address) ?? 1) - 1;
        if (left > 0) open.set(address, left);
        else open.delete(address);
      });
    }
    route(req, socket, head);
  });
}
