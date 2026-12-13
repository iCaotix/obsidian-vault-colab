import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { limitKey } from './addresses.ts';
import { Slots } from './ratelimit.ts';

// WebSockets on the same port as the service. The node-server of Hono answers
// HTTP. The upgrade requests of the server go by path to the live documents
// (/live) or the events (/events). All other paths get 404.

export type UpgradeHandler = (req: IncomingMessage, socket: Duplex, head: Buffer) => void;

/** The part of a Node server that this code uses: its upgrade requests. */
export interface UpgradeSource {
  on(event: 'upgrade', listener: (req: IncomingMessage, socket: Duplex, head: Buffer) => void): unknown;
}

/**
 * The address of a client, as the limits count it (limitKey). Behind a proxy
 * that sets X-Forwarded-For, it is the last entry of that header
 * (VAULT_COLAB_TRUST_PROXY). Caddy replaces the header from clients that it
 * does not trust, thus its last entry is the client. Without a proxy, it is the
 * address of the connection.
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
 * The path of the target of an upgrade request, without its query. Null when
 * the target is not a simple path (`http://…`, `//…`, `*`) or is not a valid
 * URL. Never throws.
 */
export function upgradePath(target: string | undefined): string | null {
  // `//host/path` becomes the path of a different host.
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
  /** The maximum number of concurrent WebSockets from one client address, with and without a login. */
  perAddress: number;
  trustProxy: boolean;
}

/**
 * The limit of the service. It is much more than the devices of one household
 * use, with one socket each for /events and /live.
 */
export const UPGRADE_LIMIT_PER_ADDRESS = 100;

/**
 * Routes upgrades by path. `limit` is the maximum number of concurrent
 * WebSockets for one client address. A socket without a login uses memory of
 * the service for up to 10 seconds. The limits for each user start only after
 * the login. Above the limit, the answer to an upgrade is 429.
 */
export function routeUpgrades(
  server: UpgradeSource,
  routes: Record<string, UpgradeHandler>,
  limit?: UpgradeLimit,
): void {
  const open = limit && new Slots<string>(limit.perAddress);
  server.on('upgrade', (req, socket, head) => {
    // Node removes its own error listener from a socket that it gives to this
    // code. An 'error' event without a listener ends the process. For example,
    // this occurs when a client resets the connection before its answer. The
    // socket closes automatically.
    socket.on('error', () => {});
    // No code catches an error in this listener, and `new URL` throws for some
    // targets, for example `//`.
    const path = upgradePath(req.url);
    const route = path !== null && Object.hasOwn(routes, path) ? routes[path] : undefined;
    if (!route) {
      refuse(socket, '404 Not Found');
      return;
    }
    if (limit && open) {
      const forwarded = req.headers['x-forwarded-for'];
      const address = clientAddressOf(
        Array.isArray(forwarded) ? forwarded.join(',') : forwarded,
        req.socket?.remoteAddress,
        limit.trustProxy,
      );
      const done = open.take(address);
      if (!done) {
        refuse(socket, '429 Too Many Requests');
        return;
      }
      socket.once('close', done);
    }
    try {
      route(req, socket, head);
    } catch (e) {
      console.error(`error in the upgrade to ${path}:`, e);
      socket.destroy();
    }
  });
}

/**
 * Answers an upgrade without a WebSocket, and closes the socket. If a client
 * keeps its side open, the socket must not stay open.
 */
function refuse(socket: Duplex, status: string): void {
  socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`, () => socket.destroy());
}
