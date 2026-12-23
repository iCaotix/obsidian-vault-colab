// Makes the test world of the scenario tests (docs/scenario-tests.md) in dev/scenarios:
//   - bare repos remotes/alice.git and remotes/bob.git (the Git hosts)
//   - accounts alice and bob, each with a vault whose root is their repo
//   - three Obsidian vaults: Alice-A and Alice-B (two devices of alice, same vault "Alice"), and Bob
//   - the Obsidian profile that lists only these vaults
//
//   node scripts/scenarios/setup.mjs           # all steps; starts the service and Obsidian if necessary
//   node scripts/scenarios/setup.mjs files     # build the plugin, repos, accounts, vault folders, profile
//   node scripts/scenarios/setup.mjs devices   # with Obsidian open: trust, log in, first syncs, share Projects/Trip
//   node scripts/scenarios/setup.mjs plugin    # build the plugin again and load it in the three vaults
import { execFileSync, spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, openSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { api, CDP_PORT, login, PEOPLE, PLUGIN, REPO, ROOT, remotePath, SERVICE, sleep, Vault } from './lib.mjs';

const PLUGIN_DIST = path.join(REPO, 'packages/plugin/dist');
/** The sample notes. Alice-A gets them, and they go to the other devices with the first sync. */
const SAMPLE = path.join(import.meta.dirname, 'fixture');
export const DEVICES = [
  { vault: 'Alice-A', who: 'alice', serviceVault: 'Alice' },
  { vault: 'Alice-B', who: 'alice', serviceVault: 'Alice' },
  { vault: 'Bob', who: 'bob', serviceVault: 'Bob' },
];
/** The test devices ignore the config folder. Thus the plugin files do not sync between the devices. */
export const IGNORE = '.obsidian/\n';

const vaultDir = (v) => path.join(ROOT, 'vaults', v);

function copyTree(from, to) {
  for (const name of readdirSync(from)) {
    if (name === '.obsidian' || name === '.DS_Store' || name === '.trash') continue;
    const src = path.join(from, name);
    const dst = path.join(to, name);
    if (statSync(src).isDirectory()) {
      mkdirSync(dst, { recursive: true });
      copyTree(src, dst);
    } else copyFileSync(src, dst);
  }
}

function buildPlugin() {
  execFileSync('npm', ['run', 'build:plugin'], { cwd: REPO, stdio: 'inherit' });
}

function copyPlugin(vault) {
  const pdir = path.join(vaultDir(vault), '.obsidian/plugins', PLUGIN);
  mkdirSync(pdir, { recursive: true });
  for (const f of ['main.js', 'manifest.json', 'styles.css'])
    copyFileSync(path.join(PLUGIN_DIST, f), path.join(pdir, f));
}

function makeVault(d) {
  const dir = vaultDir(d.vault);
  copyPlugin(d.vault);
  writeFileSync(path.join(dir, '.obsidian/community-plugins.json'), JSON.stringify([PLUGIN]));
  const data = path.join(dir, '.obsidian/plugins', PLUGIN, 'data.json');
  if (!existsSync(data)) {
    writeFileSync(
      data,
      JSON.stringify({
        serviceUrl: SERVICE,
        username: d.who,
        deviceName: `${d.vault} (test)`,
        autoSync: false,
        ignore: IGNORE,
      }),
    );
  }
  if (d.vault === 'Alice-A' && !existsSync(path.join(dir, 'Welcome.md'))) {
    copyTree(SAMPLE, dir);
    mkdirSync(path.join(dir, 'Private'), { recursive: true });
    writeFileSync(path.join(dir, 'Private/Diary.md'), '# Diary\n\nBob never sees this.\n');
  }
  if (d.vault === 'Bob' && !existsSync(path.join(dir, 'Welcome.md'))) {
    writeFileSync(path.join(dir, 'Welcome.md'), "# Bob's vault\n");
  }
}

async function provision(who) {
  const p = PEOPLE[who];
  const admin = (
    await api(null, 'POST', '/login', { username: 'admin', password: 'admin-password', device_name: 'setup' })
  ).token;
  let token;
  try {
    token = await login(who, 'setup');
  } catch {
    const { token: invite } = await api(admin, 'POST', '/invites');
    await api(null, 'POST', '/register', {
      invite,
      username: p.username,
      password: p.password,
      author_name: p.name,
      author_email: `${who}@example.invalid`,
    });
    token = await login(who, 'setup');
  }
  const me = await api(token, 'GET', '/me');
  let vault = me.vaults.find((v) => v.name === p.name);
  vault ??= await api(token, 'POST', '/vaults', { name: p.name });
  if (!vault.mounts?.some((m) => m.kind === 'root')) {
    if (!existsSync(remotePath(who))) {
      execFileSync('git', ['init', '--quiet', '--bare', '--initial-branch=main', remotePath(who)]);
    }
    const repo = await api(token, 'POST', '/repos', { url: remotePath(who), branch: 'main', auth_kind: 'none' });
    await api(token, 'POST', `/repos/${repo.id}/verify`);
    await api(token, 'PUT', `/vaults/${vault.id}/root`, { repo_id: repo.id });
  }
  await api(token, 'POST', '/logout');
}

function writeProfile() {
  const profile = path.join(ROOT, 'obsidian-profile');
  mkdirSync(profile, { recursive: true });
  const vaults = {};
  DEVICES.forEach((d, i) => {
    vaults[`collabtest000${i + 1}`] = { path: vaultDir(d.vault), ts: Date.now(), open: true };
  });
  writeFileSync(path.join(profile, 'obsidian.json'), JSON.stringify({ vaults }));
}

async function reachable(url) {
  try {
    return (await fetch(url)).ok;
  } catch {
    return false;
  }
}

/** Starts a script in the background, with its output in dev/scenarios/<log>, and waits for `url`. */
async function startDetached(script, log, url) {
  if (await reachable(url)) return;
  mkdirSync(ROOT, { recursive: true });
  const out = openSync(path.join(ROOT, log), 'a');
  spawn(path.join(import.meta.dirname, script), [], { detached: true, stdio: ['ignore', out, out] }).unref();
  for (let i = 0; i < 120; i++) {
    if (await reachable(url)) return;
    await sleep(500);
  }
  throw new Error(`${script} did not start, see ${path.join(ROOT, log)}`);
}

/** A new vault asks if the user trusts its plugins. This answers yes and loads the plugin. */
async function trust(v) {
  await v.eval(
    `if (!app.plugins.isEnabled()) await app.plugins.setEnable(true);
     if (!app.plugins.plugins["${PLUGIN}"]) { await app.plugins.loadManifests(); await app.plugins.enablePlugin("${PLUGIN}"); }
     document.querySelectorAll('.modal-container .modal-close-button').forEach((b) => b.click());
     return true;`,
  );
  await v.ready();
}

async function files() {
  buildPlugin();
  mkdirSync(path.join(ROOT, 'remotes'), { recursive: true });
  for (const who of ['alice', 'bob']) await provision(who);
  for (const d of DEVICES) makeVault(d);
  writeProfile();
  console.log(`accounts, repos, vaults and profile are ready in ${ROOT}`);
}

async function devices() {
  const v = {};
  for (const d of DEVICES) {
    v[d.vault] = await Vault.open(d.vault);
    await trust(v[d.vault]);
    const token = await login(d.who, `${d.vault} (test)`);
    const vault = (await api(token, 'GET', '/me')).vaults.find((x) => x.name === d.serviceVault);
    await v[d.vault].logIn(token, d.who, vault.id);
    await v[d.vault].setSettings({ autoSync: false, ignore: IGNORE });
    await v[d.vault].closeEditors();
  }
  for (const name of ['Alice-A', 'Alice-B', 'Bob']) {
    const r = await v[name].sync();
    console.log(`first sync ${name}: ok=${r.ok}, wrote ${r.written.length} paths, ${JSON.stringify(r.notices)}`);
  }
  // Alice shares Projects/Trip with bob (can edit). Bob mounts it as Trip.
  const alice = await login('alice', 'setup');
  const bob = await login('bob', 'setup');
  const me = await api(alice, 'GET', '/me');
  const repoId = me.repos[0].id;
  // GET /shares (docs/design/api.md) is not a route of the service. /me has the shares.
  let share = (me.shares_owned ?? []).find((s) => s.path?.replace(/\/$/, '') === 'Projects/Trip');
  share ??= await api(alice, 'POST', '/shares', {
    repo_id: repoId,
    path: 'Projects/Trip',
    recipient: 'bob',
    mode: 'rw',
  });
  const bobVault = (await api(bob, 'GET', '/me')).vaults.find((x) => x.name === 'Bob');
  if (!bobVault.mounts.some((m) => m.kind !== 'root')) {
    await api(bob, 'POST', `/shares/${share.id}/mounts`, { vault_id: bobVault.id, name: 'Trip' });
  }
  for (const name of ['Bob', 'Alice-A', 'Alice-B']) {
    const r = await v[name].sync();
    console.log(`sync ${name}: ok=${r.ok}, wrote ${JSON.stringify(r.written)}`);
  }
  for (const name of Object.keys(v)) console.log(name, JSON.stringify(await v[name].files()));
  for (const x of Object.values(v)) x.close();
}

async function plugin() {
  buildPlugin();
  for (const d of DEVICES) {
    copyPlugin(d.vault);
    const v = await Vault.open(d.vault);
    await v.reloadPlugin();
    console.log(`${d.vault}: plugin ${await v.eval(`return app.plugins.manifests["${PLUGIN}"].version;`)} loaded`);
    v.close();
  }
}

const step = process.argv[2] ?? 'all';
if (step === 'all') {
  await startDetached('service.sh', 'service.log', `${SERVICE}/healthz`);
  await files();
  await startDetached('obsidian.sh', 'obsidian.log', `http://127.0.0.1:${CDP_PORT}/json/version`);
  await devices();
} else if (step === 'files') await files();
else if (step === 'devices') await devices();
else if (step === 'plugin') await plugin();
else console.log('usage: node scripts/scenarios/setup.mjs [all|files|devices|plugin]');
