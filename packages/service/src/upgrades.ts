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

export function routeUpgrades(server: UpgradeSource, routes: Record<string, UpgradeHandler>): void {
  server.on('upgrade', (req, socket, head) => {
    const path = new URL(req.url ?? '/', 'http://localhost').pathname;
    const route = Object.hasOwn(routes, path) ? routes[path] : undefined;
    if (!route) {
      socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    route(req, socket, head);
  });
}
