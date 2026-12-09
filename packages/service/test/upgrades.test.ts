import { EventEmitter } from 'node:events';
import type { IncomingMessage } from 'node:http';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { clientAddressOf, routeUpgrades } from '../src/upgrades.ts';

// WebSocket upgrades: routed by path, and at most so many open at once per
// client address, whether they have logged in or not.

function setup(trustProxy = false) {
  const server = new EventEmitter();
  const routed: PassThrough[] = [];
  routeUpgrades(
    server,
    { '/events': (_req, socket) => routed.push(socket as PassThrough) },
    { perAddress: 2, trustProxy },
  );
  const upgrade = (address: string, path = '/events', forwardedFor?: string) => {
    const socket = new PassThrough();
    let written = '';
    socket.on('data', (d: Buffer) => {
      written += d.toString();
    });
    const req = {
      url: path,
      headers: forwardedFor ? { 'x-forwarded-for': forwardedFor } : {},
      socket: { remoteAddress: address },
    } as unknown as IncomingMessage;
    server.emit('upgrade', req, socket, Buffer.alloc(0));
    return { socket, answer: () => written };
  };
  return { routed, upgrade };
}

describe('routeUpgrades', () => {
  it('answers 429 past the limit per address, and makes room as sockets close', async () => {
    const { routed, upgrade } = setup();
    const first = upgrade('203.0.113.5');
    upgrade('203.0.113.5');
    const third = upgrade('203.0.113.5');
    await new Promise((r) => setImmediate(r));
    expect(routed).toHaveLength(2);
    expect(third.answer()).toMatch(/^HTTP\/1.1 429 /);
    // Another address has its own count.
    upgrade('198.51.100.7');
    expect(routed).toHaveLength(3);

    first.socket.destroy();
    await new Promise((r) => setImmediate(r));
    upgrade('203.0.113.5');
    expect(routed).toHaveLength(4);
  });

  it('counts by the forwarded address behind a trusted proxy, and answers 404 off the routes', async () => {
    const { routed, upgrade } = setup(true);
    upgrade('127.0.0.1', '/events', '203.0.113.5');
    upgrade('127.0.0.1', '/events', '203.0.113.5');
    upgrade('127.0.0.1', '/events', '198.51.100.7');
    expect(routed).toHaveLength(3);
    const other = upgrade('127.0.0.1', '/nothing', '192.0.2.1');
    await new Promise((r) => setImmediate(r));
    expect(other.answer()).toMatch(/^HTTP\/1.1 404 /);
  });
});

describe('clientAddressOf', () => {
  it('takes the last forwarded entry only behind a trusted proxy', () => {
    expect(clientAddressOf('1.1.1.1, 203.0.113.5', '127.0.0.1', true)).toBe('203.0.113.5');
    expect(clientAddressOf('203.0.113.5', '127.0.0.1', false)).toBe('127.0.0.1');
    expect(clientAddressOf(undefined, undefined, true)).toBe('unknown');
  });
});
