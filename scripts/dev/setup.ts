// Prepares a local end-to-end test: two bare repos as remotes and two Obsidian
// vaults with the plugin installed. Without --manual, it also makes the
// accounts, repos and vaults on the service. Run scripts/dev/server.sh first.
//
//   node scripts/dev/setup.ts            makes the accounts, repos and vaults. Then log in and sync
//   node scripts/dev/setup.ts --manual   makes only the remotes, the vault folders and two invites.
//                                        Register and connect the repos in Obsidian
//   node scripts/dev/setup.ts --plugin   builds the plugin again and copies it into the two vaults
//   node scripts/dev/setup.ts --federation
//                                        Alice is on alices-server, Bob is on bobs-server, and the
//                                        services are peers. Run scripts/dev/federation.sh first.
//                                        With --plugin, copies only the plugin into these vaults
//   node scripts/dev/setup.ts --containers
//                                        the same with the two containers of
//                                        scripts/dev/containers.sh, which contain the repos
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const containers = process.argv.includes('--containers');
const federation = containers || process.argv.includes('--federation');
// Federation has its own services, repos and vaults, apart from those of the single service.
const DEV = join(ROOT, containers ? 'dev/containers' : federation ? 'dev/federation' : 'dev');
const SERVICE = `http://localhost:${process.env.PORT ?? 8787}`;
/** The two services of scripts/dev/federation.sh or of scripts/dev/containers.sh. */
const ALICES = { url: `http://127.0.0.1:${containers ? 18788 : 8788}`, name: 'alices-server' };
const BOBS = { url: `http://127.0.0.1:${containers ? 18789 : 8789}`, name: 'bobs-server' };
const PLUGIN_DIST = join(ROOT, 'packages/plugin/dist');
const mode = process.argv.includes('--plugin') ? 'plugin' : process.argv.includes('--manual') ? 'manual' : 'quick';

interface Person {
  username: string;
  password: string;
  name: string;
  vault: string;
  /** The service at which the person logs in. */
  service: string;
  notes: Record<string, string>;
}

const bobAddress = federation ? `bob@${BOBS.name}` : 'bob';

const PEOPLE: Person[] = [
  {
    username: 'alice',
    password: 'alice-password',
    name: 'Alice',
    vault: 'Alice',
    service: federation ? ALICES.url : SERVICE,
    notes: {
      'Welcome.md': `# Alice's vault\n\nShare \`Projects/Trip\` with ${bobAddress} from its folder menu.\n`,
      'Projects/Trip/Packing.md': '# Packing\n\n- tent\n- stove\n- map\n',
      'Projects/Trip/Route.md': '# Route\n\nNorth along the coast.\n',
      'Private/Diary.md': '# Diary\n\nBob never sees this.\n',
    },
  },
  {
    username: 'bob',
    password: 'bob-password',
    name: 'Bob',
    vault: 'Bob',
    service: federation ? BOBS.url : SERVICE,
    notes: {
      'Welcome.md':
        "# Bob's vault\n\nAdd the folder that Alice shares with the command\n*Vault Colab: Add a folder shared with you*.\n",
    },
  },
];

// With containers, the Git hosts are bare repos inside them. containers.sh makes these repos.
const remote = (p: Person) =>
  containers ? `/data/remotes/${p.username}.git` : join(DEV, 'remotes', `${p.username}.git`);
const vaultDir = (p: Person) => join(DEV, 'vaults', p.vault);
const pluginDir = (p: Person) => join(vaultDir(p), '.obsidian/plugins/vault-colab');

function buildPlugin(): void {
  execFileSync('npm', ['run', 'build:plugin'], { cwd: ROOT, stdio: 'ignore' });
}

function installPlugin(p: Person): void {
  mkdirSync(pluginDir(p), { recursive: true });
  for (const file of ['main.js', 'manifest.json', 'styles.css'])
    copyFileSync(join(PLUGIN_DIST, file), join(pluginDir(p), file));
}

function createVault(p: Person): void {
  installPlugin(p);
  writeFileSync(join(vaultDir(p), '.obsidian/community-plugins.json'), JSON.stringify(['vault-colab']));
  const data = join(pluginDir(p), 'data.json');
  if (!existsSync(data)) {
    writeFileSync(
      data,
      JSON.stringify({ serviceUrl: p.service, username: p.username, deviceName: `${p.name}'s test vault` }),
    );
  }
  for (const [path, text] of Object.entries(p.notes)) {
    const file = join(vaultDir(p), path);
    if (existsSync(file)) continue;
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  }
}

function createRemote(p: Person): void {
  if (containers || existsSync(remote(p))) return;
  mkdirSync(dirname(remote(p)), { recursive: true });
  execFileSync('git', ['init', '--quiet', '--bare', '--initial-branch=main', remote(p)]);
}

async function api<T>(service: string, token: string | null, method: string, path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(`${service}${path}`, {
    method,
    headers,
    body: body === undefined ? null : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${text}`);
  return (text ? JSON.parse(text) : null) as T;
}

async function login(service: string, username: string, password: string): Promise<string | null> {
  try {
    return (
      await api<{ token: string }>(service, null, 'POST', '/login', { username, password, device_name: 'dev setup' })
    ).token;
  } catch {
    return null;
  }
}

async function adminToken(service: string): Promise<string> {
  try {
    await fetch(`${service}/healthz`);
  } catch {
    const script = containers
      ? 'scripts/dev/containers.sh'
      : federation
        ? 'scripts/dev/federation.sh'
        : 'scripts/dev/server.sh';
    throw new Error(`there is no service at ${service}. Start ${script} first`);
  }
  const token = await login(service, 'admin', 'admin-password');
  if (!token)
    throw new Error(`could not log in as admin at ${service}. Was the service made with a different admin password?`);
  return token;
}

async function invite(service: string, admin: string): Promise<string> {
  return (await api<{ token: string }>(service, admin, 'POST', '/invites')).token;
}

/** Bob's service uses an invite from Alice's service, if the two are not peers. */
async function peerServices(): Promise<void> {
  const [alices, bobs] = [await adminToken(ALICES.url), await adminToken(BOBS.url)];
  const peers = await api<{ name: string; state: string }[]>(BOBS.url, bobs, 'GET', '/admin/peers');
  if (peers.some((p) => p.name === ALICES.name && p.state === 'active')) return;
  const code = await api<{ url: string; code: string }>(ALICES.url, alices, 'POST', '/admin/peers/invites');
  await api(BOBS.url, bobs, 'POST', '/admin/peers', { url: code.url, code: code.code });
}

/** The same steps as in the Log in dialog and the Connect dialog of the plugin. */
async function provision(p: Person): Promise<void> {
  const s = p.service;
  const admin = await adminToken(s);
  let token = await login(s, p.username, p.password);
  if (!token) {
    await api(s, null, 'POST', '/register', {
      invite: await invite(s, admin),
      username: p.username,
      password: p.password,
      author_name: p.name,
    });
    token = (await login(s, p.username, p.password))!;
  }
  const me = await api<{ vaults: { id: number; name: string; mounts: { kind: string }[] }[] }>(s, token, 'GET', '/me');
  let vault = me.vaults.find((v) => v.name === p.vault);
  vault ??= await api(s, token, 'POST', '/vaults', { name: p.vault });
  if (!vault!.mounts.some((m) => m.kind === 'root')) {
    const repo = await api<{ id: number }>(s, token, 'POST', '/repos', {
      url: remote(p),
      branch: 'main',
      auth_kind: 'none',
    });
    await api(s, token, 'POST', `/repos/${repo.id}/verify`);
    await api(s, token, 'PUT', `/vaults/${vault!.id}/root`, { repo_id: repo.id });
  }
  await api(s, token, 'POST', '/logout');
}

buildPlugin();
if (mode === 'plugin') {
  for (const p of PEOPLE) installPlugin(p);
  console.log(
    'The plugin is built again and copied into the two vaults. To use it, reload Obsidian in each vault (Cmd+R).',
  );
  process.exit(0);
}

for (const p of PEOPLE) {
  createRemote(p);
  createVault(p);
}

if (federation) {
  console.log(`\nServices: ${ALICES.name} at ${ALICES.url}, ${BOBS.name} at ${BOBS.url}   (admin / admin-password)\n`);
} else {
  console.log(`\nService:  ${SERVICE}   (admin / admin-password)\n`);
}
if (mode === 'quick' || federation) {
  for (const p of PEOPLE) await provision(p);
  if (federation) await peerServices();
  for (const p of PEOPLE) {
    console.log(`${p.name}: vault ${vaultDir(p)}, at ${p.service}`);
    console.log(`  log in as ${p.username} / ${p.password}, select the vault "${p.vault}", then click Sync now`);
  }
  if (federation) console.log(`\nThe services are peers: Alice shares with ${bobAddress}.`);
} else {
  const admin = await adminToken(SERVICE);
  for (const p of PEOPLE) {
    console.log(`${p.name}: vault ${vaultDir(p)}`);
    console.log(`  invite code: ${await invite(SERVICE, admin)}`);
    console.log(`  repo path for "Local path, no credential": ${remote(p)}`);
  }
}
console.log('\nOpen each vault folder in Obsidian (Open folder as vault). When Obsidian asks, trust the plugin.');
