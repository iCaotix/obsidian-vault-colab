// spike-gitea.sh runs this script. It starts the Gitea container and gives the
// connection data in the environment.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { commitChanges } from '../src/git/commit.ts';
import { BareRepo } from '../src/git/repo.ts';
import { generateDeployKey, parseSshTarget, scanHostKeys } from '../src/git/ssh.ts';

const http = need('GITEA_HTTP');
const sshPort = need('GITEA_SSH_PORT');
const user = need('GITEA_USER');
const pass = need('GITEA_PASS');
const url = `ssh://git@127.0.0.1:${sshPort}/${user}/vault.git`;
const enc = new TextEncoder();
const service = { name: 'Vault Colab', email: 'noreply@vault-colab.invalid' };

const root = await mkdtemp(join(tmpdir(), 'vault-colab-spike-'));
try {
  const key = await generateDeployKey('vault-colab spike');
  await api('POST', `/repos/${user}/vault/keys`, { title: 'vault-colab', key: key.publicKey, read_only: false });
  step('the deploy key is registered');

  const target = parseSshTarget(url);
  assert.ok(target);
  const knownHosts = await scanHostKeys(target);
  step(`the host key is recorded (${knownHosts.trim().split('\n').length} keys)`);

  const auth = { kind: 'ssh' as const, privateKey: key.privateKey, knownHosts };
  const svc = await BareRepo.clone(url, join(root, 'svc.git'), 'main', auth);
  assert.equal(await svc.head(), null);
  step('cloned the empty repo through SSH');

  await svc.probePush('refs/vault-colab/probe');
  step('the probe push was successful and is removed');

  const h1 = await commitChanges(svc, {
    changes: [{ op: 'create', path: 'Projects/Trip/Packing.md', content: enc.encode('- tent\n') }],
    author: { name: 'Marcel', email: 'marcel@users.noreply.vault-colab.invalid' },
    committer: service,
    message: 'Initial import',
  });
  step(`pushed the initial commit ${h1.slice(0, 8)}`);

  const other = await BareRepo.clone(url, join(root, 'other.git'), 'main', auth);
  const sha = (await svc.entriesAt(h1, ['Projects/Trip/Packing.md'])).get('Projects/Trip/Packing.md')!.sha;
  let attempts = 0;
  const h2 = await commitChanges(svc, {
    changes: [{ op: 'update', path: 'Projects/Trip/Packing.md', sha, content: enc.encode('- tent\n- stove\n') }],
    author: { name: 'Anna', email: 'anna@users.noreply.vault-colab.invalid' },
    committer: service,
    message: 'Anna: 1 file via Vault Colab',
    beforePush: async (attempt) => {
      attempts = attempt;
      if (attempt === 1) {
        await commitChanges(other, {
          changes: [{ op: 'create', path: 'Inbox.md', content: enc.encode('race\n') }],
          author: { name: 'Marcel', email: 'marcel@users.noreply.vault-colab.invalid' },
          committer: { name: 'Marcel', email: 'marcel@users.noreply.vault-colab.invalid' },
          message: 'pushed from a different client',
        });
      }
    },
  });
  assert.equal(attempts, 2);
  step(`the first push was too late, made the commit again and pushed ${h2.slice(0, 8)}`);

  const commit = (await api('GET', `/repos/${user}/vault/git/commits/${h2}`)) as {
    commit: { author: { name: string }; committer: { name: string } };
  };
  assert.equal(commit.commit.author.name, 'Anna');
  assert.equal(commit.commit.committer.name, 'Vault Colab');
  step('Gitea shows Anna as the author and Vault Colab as the committer');

  const bogus = knownHosts.replace(
    /ssh-ed25519 \S+/,
    'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBogusBogusBogusBogusBogusBogusBogusBogus0',
  );
  const pinned = {
    kind: 'ssh' as const,
    privateKey: key.privateKey,
    knownHosts: `${bogus
      .split('\n')
      .filter((l) => l.includes('ssh-ed25519'))
      .join('\n')}\n`,
  };
  await assert.rejects(BareRepo.clone(url, join(root, 'mitm.git'), 'main', pinned));
  step('a changed host key is rejected');

  console.log('\nthe spike was successful');
} finally {
  await rm(root, { recursive: true, force: true });
}

async function api(method: string, path: string, body?: unknown): Promise<unknown> {
  const res = await fetch(`${http}/api/v1${path}`, {
    method,
    headers: {
      authorization: `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`,
      'content-type': 'application/json',
    },
    body: body === undefined ? null : JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${await res.text()}`);
  return res.json();
}

function need(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set. Run spike-gitea.sh`);
  return v;
}

function step(text: string): void {
  console.log(`ok  ${text}`);
}
