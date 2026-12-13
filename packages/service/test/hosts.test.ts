import { describe, expect, it } from 'vitest';
import { allowedHosts, isPrivateAddress, privateHostProblem, repoHost, repoUrlProblem } from '../src/git/hosts.ts';

// The service rejects repo hosts on private addresses, if the admin does not
// list them (VAULT_COLAB_PRIVATE_GIT_HOSTS).

const none = allowedHosts();
const dns = (answers: Record<string, string[]>) => async (host: string) => answers[host] ?? [];

describe('isPrivateAddress', () => {
  it.each([
    ['127.0.0.1', true],
    ['10.1.2.3', true],
    ['172.20.0.1', true],
    ['192.168.178.1', true],
    ['169.254.169.254', true],
    ['100.100.1.1', true],
    ['0.0.0.0', true],
    ['::1', true],
    ['::', true],
    ['fd12:3456::1', true],
    ['fe80::1', true],
    ['::ffff:10.0.0.1', true],
    ['::ffff:a00:1', true],
    ['64:ff9b::a00:1', true],
    ['64:ff9b::8c52:7903', false],
    ['2002:a00:1::', true],
    ['::10.0.0.1', true],
    ['::ffff:140.82.121.3', false],
    ['140.82.121.3', false],
    ['2606:50c0:8000::153', false],
    ['172.32.0.1', false],
    ['not an address', false],
  ])('%s', (address, expected) => {
    expect(isPrivateAddress(address)).toBe(expected);
  });
});

describe('repoHost', () => {
  it.each([
    ['git@github.com:anna/vault.git', 'ssh', 'github.com'],
    ['ssh://git@[fd00::5]:2222/x.git', 'ssh', 'fd00::5'],
    ['https://192.168.1.50:3000/anna/vault.git', 'https', '192.168.1.50'],
    ['https://[::1]/x.git', 'https', '::1'],
    ['/srv/test.git', 'none', null],
  ] as const)('%s', (url, kind, expected) => {
    expect(repoHost(url, kind)).toBe(expected);
  });
});

describe('repoUrlProblem', () => {
  it.each([
    ['git@github.com:anna/vault.git', 'ssh'],
    ['ssh://git@git.example:2222/anna/vault.git', 'ssh'],
    ['git@[::1]:x.git', 'ssh'],
    ['https://github.com/anna/vault.git', 'https'],
    ['https://git.example:3000/@anna/vault.git', 'https'],
    ['/srv/a test.git', 'none'],
  ] as const)('accepts %s', (url, kind) => {
    expect(repoUrlProblem(url, kind)).toBeNull();
  });

  // With these URLs, git connects to a different host than the check found, or
  // runs a helper program, or the URL contains a password.
  it.each([
    ['https://public.example\\@192.168.1.1/x', 'https'],
    ['https://anna:token@github.com/x', 'https'],
    ['https://@github.com/x', 'https'],
    ['https://public.example#@192.168.1.1/x', 'https'],
    ['https://public.example?x', 'https'],
    ['https://github.com/x\n', 'https'],
    ['http://github.com/x', 'https'],
    ['ext::sh -c id', 'ssh'],
    ['http::https://192.168.1.1/x', 'ssh'],
    ['fd::3', 'ssh'],
    ['-oProxyCommand=id@host:x', 'ssh'],
  ] as const)('rejects %s', (url, kind) => {
    expect(repoUrlProblem(url, kind)).not.toBeNull();
  });
});

describe('privateHostProblem', () => {
  it('rejects private addresses, from the URL or from DNS, and accepts public addresses', async () => {
    expect(await privateHostProblem('192.168.1.50', none, null)).toMatch(/private address/);
    expect(await privateHostProblem('localhost', none, null)).toMatch(/private address/);
    expect(await privateHostProblem('git.lan', none, null)).toBeNull();
    const resolve = dns({
      'git.lan': ['192.168.1.50'],
      'github.com': ['140.82.121.3'],
      'both.example': ['140.82.121.3', '10.0.0.1'],
    });
    expect(await privateHostProblem('git.lan', none, resolve)).toBe(
      'git.lan (192.168.1.50) is a private address. The admin can permit it in VAULT_COLAB_PRIVATE_GIT_HOSTS',
    );
    expect(await privateHostProblem('both.example', none, resolve)).toMatch(/10\.0\.0\.1/);
    expect(await privateHostProblem('github.com', none, resolve)).toBeNull();
    // A name without an address. git cannot connect to it.
    expect(
      await privateHostProblem('gone.example', none, async () => Promise.reject(new Error('ENOTFOUND'))),
    ).toBeNull();
  });

  it('accepts the hosts that the admin lists: a name, an address or a subnet', async () => {
    const resolve = dns({ 'git.lan': ['192.168.1.50'], 'nas.lan': ['192.168.1.30'], 'other.lan': ['10.0.0.9'] });
    const allowed = allowedHosts(['GIT.lan', '10.0.0.0/24, fd00::/8']);
    expect(await privateHostProblem('git.lan', allowed, resolve)).toBeNull();
    expect(await privateHostProblem('other.lan', allowed, resolve)).toBeNull();
    expect(await privateHostProblem('fd00::5', allowed, null)).toBeNull();
    expect(await privateHostProblem('nas.lan', allowed, resolve)).toMatch(/private address/);
    expect(await privateHostProblem('192.168.1.50', allowedHosts(['192.168.1.50']), null)).toBeNull();
    expect(await privateHostProblem('::ffff:192.168.1.50', allowedHosts(['192.168.1.50']), null)).toBeNull();
  });

  it('rejects a setting that it cannot read', () => {
    expect(() => allowedHosts(['git.lan', 'http://git.lan'])).toThrow(/http:\/\/git\.lan/);
    expect(() => allowedHosts(['10.0.0.0/x'])).toThrow();
  });
});
