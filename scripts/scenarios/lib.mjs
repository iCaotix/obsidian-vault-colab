// Drives the test vaults in the second Obsidian over CDP, the Vault Collab service over HTTP, and the
// repos with git. The procedure and the results are in docs/scenario-tests.md.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

/** The root of the repo. */
export const REPO = path.resolve(import.meta.dirname, '../..');
/** The data of the test world (service, repos, vaults, Obsidian profile). Git ignores dev/. */
export const ROOT = path.resolve(process.env.SCENARIO_DIR ?? path.join(REPO, 'dev/scenarios'));
/** The results of the last run, which go into the repo. */
export const RESULTS_DIR = path.join(import.meta.dirname, 'results');
export const SERVICE_PORT = Number(process.env.SCENARIO_PORT ?? 8790);
export const SERVICE = `http://localhost:${SERVICE_PORT}`;
export const CDP_PORT = Number(process.env.CDP_PORT ?? 9334);
const PORT = CDP_PORT;
export const PLUGIN = 'vault-collab';
export const PEOPLE = {
  alice: { username: 'alice', password: 'alice-password', name: 'Alice' },
  bob: { username: 'bob', password: 'bob-password', name: 'Bob' },
};

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const sha = (buf) => createHash('sha256').update(buf).digest('hex').slice(0, 12);

// --- Service API ---

/** A request to the service. On 429, it waits for `retry_after` and tries again, as the plugin does. */
export async function api(token, method, p, body) {
  const headers = { 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(`${SERVICE}${p}`, {
      method,
      headers,
      body: body === undefined ? null : JSON.stringify(body),
    });
    const text = await res.text();
    if (res.status === 429 && attempt < 20) {
      const wait = JSON.parse(text || '{}').retry_after ?? 1;
      await sleep(Math.min(wait, 60) * 1000);
      continue;
    }
    if (!res.ok) throw new Error(`${method} ${p}: ${res.status} ${text}`);
    return text ? JSON.parse(text) : null;
  }
}

export async function login(who, device = 'harness') {
  const p = PEOPLE[who] ?? { username: who, password: `${who}-password` };
  return (await api(null, 'POST', '/login', { username: p.username, password: p.password, device_name: device })).token;
}

// --- Repos (another Git client, as an owner who pushes from a laptop) ---

export const remotePath = (who) => path.join(ROOT, 'remotes', `${who}.git`);

/** The bare clone of the service for a repo URL (the service keeps one clone for each repo). */
export function serviceClone(who) {
  const dir = path.join(ROOT, 'service', 'clones');
  for (const d of readdirSync(dir)) {
    const full = path.join(dir, d);
    try {
      const url = execFileSync('git', ['--git-dir', full, 'config', '--get', 'remote.origin.url'], {
        encoding: 'utf8',
      }).trim();
      if (url === remotePath(who)) return full;
    } catch {}
  }
  throw new Error(`no service clone for ${who}`);
}

const git = (gitDir, ...args) => execFileSync('git', ['--git-dir', gitDir, ...args], { maxBuffer: 1024 * 1024 * 1024 });

/** The working copy of the service (synced, not yet saved), as the devices see it. */
export const working = {
  list(who, prefix = '') {
    const out = git(serviceClone(who), 'ls-tree', '-r', '--name-only', '-z', 'refs/vault-collab/work').toString('utf8');
    return out
      .split('\0')
      .filter(Boolean)
      .filter((p) => p.startsWith(prefix))
      .sort();
  },
  cat(who, file) {
    try {
      return git(serviceClone(who), 'show', `refs/vault-collab/work:${file}`);
    } catch {
      return null;
    }
  },
};

/** The branch on the host (what was saved). */
export const branch = {
  list(who, prefix = '') {
    try {
      return git(remotePath(who), 'ls-tree', '-r', '--name-only', '-z', 'main')
        .toString('utf8')
        .split('\0')
        .filter((p) => p !== '' && p.startsWith(prefix))
        .sort();
    } catch {
      return [];
    }
  },
  log: (who, n = 5) => git(remotePath(who), 'log', `-${n}`, '--format=%h %an: %s').toString('utf8').trim().split('\n'),
};

/**
 * Changes the repo with a different Git client: clone, `fn(dir)` changes files, commit, push.
 * The service sees the push at its next fetch.
 */
export function pushFromOtherClient(who, message, fn) {
  const dir = mkdtempSync(path.join(tmpdir(), 'collab-push-'));
  try {
    execFileSync('git', ['clone', '--quiet', remotePath(who), dir]);
    fn(dir);
    execFileSync('git', ['-C', dir, 'add', '-A']);
    execFileSync('git', [
      '-C',
      dir,
      '-c',
      'user.name=Other client',
      '-c',
      'user.email=other@example.invalid',
      'commit',
      '--quiet',
      '--allow-empty',
      '-m',
      message,
    ]);
    execFileSync('git', ['-C', dir, 'push', '--quiet', 'origin', 'HEAD:main']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
export const writeIn = (dir, file, content) => {
  mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  writeFileSync(path.join(dir, file), content);
};

// --- Vault windows ---

export class Vault {
  constructor(name, wsUrl) {
    this.name = name;
    this.wsUrl = wsUrl;
    this.nextId = 1;
    this.pending = new Map();
  }

  static async open(name) {
    for (let attempt = 0; attempt < 40; attempt++) {
      const targets = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
      const page = targets.find(
        (t) =>
          t.type === 'page' &&
          t.url.startsWith('app://obsidian.md/index.html') &&
          t.title.includes(` - ${name} - Obsidian`),
      );
      if (page) {
        const v = new Vault(name, page.webSocketDebuggerUrl);
        await v.connect();
        await v.useVaultTrash();
        return v;
      }
      await sleep(1000);
    }
    throw new Error(`No window for vault ${name}`);
  }

  /**
   * The plugin moves a deleted file to the trash of the system, if it can. Here it uses `.trash/` of
   * the vault. Thus the tests can see the files, and the trash of the computer stays empty. Each load
   * of a window makes a new adapter.
   */
  async useVaultTrash() {
    for (let i = 0; i < 100; i++) {
      const done = await this.eval(
        `if (!globalThis.app?.vault?.adapter) return false;
				 app.vault.adapter.trashSystem = async () => false; return true;`,
      ).catch(() => false);
      if (done) return;
      await sleep(100);
    }
    throw new Error(`The vault ${this.name} did not load`);
  }

  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      this.ws.onopen = resolve;
      this.ws.onerror = reject;
    });
    this.ws.onmessage = (event) => {
      const msg = JSON.parse(event.data);
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message));
      else p.resolve(msg.result);
    };
  }

  close() {
    this.ws?.close();
  }

  async eval(body, args = {}) {
    const id = this.nextId++;
    const expression = `(async (args) => { ${body} })(${JSON.stringify(args)})`;
    const result = await new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(
        JSON.stringify({
          id,
          method: 'Runtime.evaluate',
          params: { expression, awaitPromise: true, returnByValue: true },
        }),
      );
    });
    if (result.exceptionDetails)
      throw new Error(
        `[${this.name}] ${result.exceptionDetails.exception?.description ?? result.exceptionDetails.text}`,
      );
    return result.result.value;
  }

  // --- Files, through the Obsidian vault API ---

  write(file, content, opts = {}) {
    return this.eval(
      `const a = app.vault.adapter;
			 const dir = args.file.split('/').slice(0, -1).join('/');
			 if (dir && !(await a.exists(dir))) await app.vault.createFolder(dir);
			 const f = app.vault.getFileByPath(args.file);
			 const o = args.mtime ? { mtime: args.mtime } : undefined;
			 if (f) await app.vault.modify(f, args.content, o); else await app.vault.create(args.file, args.content, o);
			 return app.vault.getFileByPath(args.file).stat;`,
      { file, content, mtime: opts.mtime },
    );
  }

  read(file) {
    return this.eval(`const f = app.vault.getFileByPath(args.file); return f ? await app.vault.read(f) : null;`, {
      file,
    });
  }

  /** Reads through the adapter: also files in hidden folders, which the vault API does not list. */
  readRaw(file) {
    return this.eval(
      `return (await app.vault.adapter.exists(args.file)) ? await app.vault.adapter.read(args.file) : null;`,
      { file },
    );
  }

  stat(file) {
    return this.eval(`return app.vault.getAbstractFileByPath(args.file)?.stat ?? null;`, { file });
  }

  exists(file) {
    return this.eval(`return !!app.vault.getAbstractFileByPath(args.file);`, { file });
  }

  /** Deletes for good (not into .trash, which would sync, and not into the macOS Trash). */
  remove(file) {
    return this.eval(
      `const f = app.vault.getAbstractFileByPath(args.file); if (!f) throw new Error('missing ' + args.file);
			 await app.vault.delete(f, true); return true;`,
      { file },
    );
  }

  rename(from, to) {
    return this.eval(
      `const f = app.vault.getAbstractFileByPath(args.from); if (!f) throw new Error('missing ' + args.from);
			 const dir = args.to.split('/').slice(0, -1).join('/');
			 if (dir && !(await app.vault.adapter.exists(dir))) await app.vault.createFolder(dir);
			 await app.fileManager.renameFile(f, args.to); return true;`,
      { from, to },
    );
  }

  mkdir(dir) {
    return this.eval(`await app.vault.createFolder(args.dir); return true;`, { dir });
  }

  /** Sorted paths (folders end with /), without hidden folders. */
  tree(prefix = '') {
    return this.eval(
      `return app.vault.getAllLoadedFiles().filter(f => f.path !== '/' && f.path.startsWith(args.prefix))
				.map(f => f.children ? f.path + '/' : f.path).sort();`,
      { prefix },
    );
  }

  files(prefix = '') {
    return this.tree(prefix).then((t) => t.filter((p) => !p.endsWith('/')));
  }

  // --- Plugin ---

  /** The settings of the plugin on this device, without the token. */
  settings() {
    return this.eval(`const s = structuredClone(app.plugins.plugins["${PLUGIN}"].status.core.settings);
			delete s.token; s.remoteSessions = Object.keys(s.remoteSessions ?? {}); return s;`);
  }

  setSettings(patch) {
    return this.eval(
      `const core = app.plugins.plugins["${PLUGIN}"].status.core; Object.assign(core.settings, args.patch);
			 await core.saveSettings(); return true;`,
      { patch },
    );
  }

  /** Logs this device in with a session token from the API, selects the vault, and loads the plugin again. */
  async logIn(token, username, vaultId) {
    await this.eval(
      `const core = app.plugins.plugins["${PLUGIN}"].status.core;
			 Object.assign(core.settings, { token: args.token, username: args.username, vaultId: args.vaultId, serviceUrl: args.url, service: args.service });
			 await core.saveSettings();
			 await app.plugins.disablePlugin("${PLUGIN}"); await app.plugins.enablePlugin("${PLUGIN}"); return true;`,
      { token, username, vaultId, url: SERVICE, service: (await api(null, 'GET', '/federation/v1/about')).public_key },
    );
    await this.ready();
  }

  async ready() {
    for (let i = 0; i < 60; i++) {
      if (await this.eval(`return !!app.plugins.plugins["${PLUGIN}"]?.status?.core;`).catch(() => false)) return;
      await sleep(250);
    }
    throw new Error(`[${this.name}] plugin not loaded`);
  }

  /** Reloads the plugin, as after a restart of Obsidian. */
  async reloadPlugin() {
    await this.eval(
      `await app.plugins.disablePlugin("${PLUGIN}"); await app.plugins.enablePlugin("${PLUGIN}"); return true;`,
    );
    await this.ready();
  }

  /**
   * One sync of all mounts, as automatic sync runs it. Returns the vault paths that it wrote, the
   * notices, errors in the console, and the text of the status bar.
   */
  sync() {
    return this.eval(
      `const p = app.plugins.plugins["${PLUGIN}"];
			 const seen = [];
			 const grab = (n) => { if (n.nodeType !== 1) return;
			   if (n.matches('.notice')) seen.push(n.innerText); else n.querySelectorAll('.notice').forEach(x => seen.push(x.innerText)); };
			 const obs = new MutationObserver(muts => { for (const m of muts) m.addedNodes.forEach(grab); });
			 obs.observe(document.body, { childList: true, subtree: true });
			 const logged = [];
			 const origError = console.error;
			 console.error = (...a) => { logged.push(a.map(x => x?.message ?? (typeof x === 'string' ? x : JSON.stringify(x))).join(' ').slice(0, 400)); origError.apply(console, a); };
			 const before = Date.now();
			 let written = null, error = null;
			 try { written = await p.auto.host.sync(); } catch (e) { error = String(e?.stack ?? e); }
			 const ms = Date.now() - before;
			 await new Promise(r => setTimeout(r, 300));
			 console.error = origError; obs.disconnect();
			 const status = p.status.el?.innerText ?? '';
			 return { ok: written !== null && !error && !seen.some(n => /fail|error|fehl/i.test(n)), written: written ?? [], ms, notices: seen, logged, error, status };`,
    );
  }

  /** Forgets the base of all mounts on this device (as after a reinstall of the plugin). */
  clearState() {
    return this.eval(
      `const dir = app.plugins.plugins["${PLUGIN}"].status.core.pluginDir + '/state';
			 if (!(await app.vault.adapter.exists(dir))) return 0;
			 const files = (await app.vault.adapter.list(dir)).files.filter(f => /mount-\\d+(\\.previous)?\\.json$/.test(f));
			 for (const f of files) await app.vault.adapter.remove(f); return files.length;`,
    );
  }

  /**
   * Answers the dialog of held deletions as a user does (docs/design/sync.md, Deletions):
   * `restore` or `delete`. Returns the number of held deletions, or 0 if nothing was held.
   */
  answerHeldDeletions(answer) {
    return this.eval(
      `const held = app.plugins.plugins["${PLUGIN}"].status.core.settings.heldDeletions;
			 if (!held) return 0;
			 const n = held.paths.length + held.emptiedShares.reduce((k, s) => k + s.paths.length, 0);
			 const selector = args.answer === 'restore' ? 'button.mod-cta:not(.mod-destructive)' : 'button.mod-destructive';
			 for (let i = 0; i < 40; i++) {
			   const b = document.querySelector('.modal-container .vault-collab ' + selector);
			   if (b) { b.click(); return n; }
			   await new Promise(r => setTimeout(r, 50));
			 }
			 throw new Error('no dialog for the held deletions');`,
      { answer },
    );
  }

  /** Closes all editors, so that no note is live. */
  closeEditors() {
    return this.eval(`app.workspace.detachLeavesOfType('markdown'); return true;`);
  }
}

export const exists = existsSync;
