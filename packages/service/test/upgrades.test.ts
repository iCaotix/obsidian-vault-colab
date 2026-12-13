import { EventEmitter } from 'node:events';
import type { IncomingMessage } from 'node:http';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { clientAddressOf, routeUpgrades, upgradePath } from '../src/upgrades.ts';

// WebSocket upgrades: the route depends on the path, and there is a limit on
// concurrent sockets for each client address, with and without a login.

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
  it('answers 429 above the limit for an address, and accepts more after sockets close', async () => {
    const { routed, upgrade } = setup();
    const first = upgrade('203.0.113.5');
    upgrade('203.0.113.5');
    const third = upgrade('203.0.113.5');
    await new Promise((r) => setImmediate(r));
    expect(routed).toHaveLength(2);
    expect(third.answer()).toMatch(/^HTTP\/1.1 429 /);
    // A different address has its own count.
    upgrade('198.51.100.7');
    expect(routed).toHaveLength(3);

    first.socket.destroy();
    await new Promise((r) => setImmediate(r));
    upgrade('203.0.113.5');
    expect(routed).toHaveLength(4);
  });

  it('counts by the forwarded address behind a trusted proxy, and answers 404 for other paths', async () => {
    const { routed, upgrade } = setup(true);
    upgrade('127.0.0.1', '/events', '203.0.113.5');
    upgrade('127.0.0.1', '/events', '203.0.113.5');
    upgrade('127.0.0.1', '/events', '198.51.100.7');
    expect(routed).toHaveLength(3);
    const other = upgrade('127.0.0.1', '/nothing', '192.0.2.1');
    await new Promise((r) => setImmediate(r));
    expect(other.answer()).toMatch(/^HTTP\/1.1 404 /);
  });

  // An error in the raw upgrade listener has no handler and ends the process.
  // An incorrect target must get 404, and must not go to `new URL` without a
  // guard.
  it('answers 404 to an incorrect upgrade target, and does not throw', async () => {
    const { routed, upgrade } = setup();
    for (const target of ['//', '//evil.example', 'http://x/y', '', 'not-a-path']) {
      const { answer } = upgrade('203.0.113.5', target);
      await new Promise((r) => setImmediate(r));
      expect(answer(), target).toMatch(/^HTTP\/1.1 404 /);
    }
    expect(routed).toHaveLength(0);
  });
});

describe('upgradePath', () => {
  it('gives the path of a correct target in origin form', () => {
    expect(upgradePath('/live')).toBe('/live');
    expect(upgradePath('/events?token=x#y')).toBe('/events');
    expect(upgradePath('/a/../b')).toBe('/b');
  });

  it('is null for all targets that are not a path in origin form', () => {
    for (const target of [undefined, '', '//', '//host/p', 'http://x/y', 'events', '*'])
      expect(upgradePath(target), String(target)).toBeNull();
  });
});

describe('clientAddressOf', () => {
  it('uses the last forwarded entry only behind a trusted proxy', () => {
    expect(clientAddressOf('1.1.1.1, 203.0.113.5', '127.0.0.1', true)).toBe('203.0.113.5');
    expect(clientAddressOf('203.0.113.5', '127.0.0.1', false)).toBe('127.0.0.1');
    expect(clientAddressOf(undefined, undefined, true)).toBe('unknown');
  });

  it('counts an IPv6 network as one client, and an IPv4 address in IPv6 form as the IPv4 address', () => {
    expect(clientAddressOf(undefined, '2001:db8:1:2::5', false)).toBe('2001:db8:1:2::/64');
    expect(clientAddressOf(undefined, '2001:db8:1:2:ffff:1:2:3', false)).toBe('2001:db8:1:2::/64');
    expect(clientAddressOf(undefined, '2001:db8:1:3::5', false)).toBe('2001:db8:1:3::/64');
    expect(clientAddressOf(undefined, '::ffff:203.0.113.5', false)).toBe('203.0.113.5');
    expect(clientAddressOf(undefined, '::ffff:cb00:7105', false)).toBe('203.0.113.5');
  });
});
