// A test of Git in Obsidian on this device, primarily on phones. It is a
// temporary plugin of its own and is not part of Vault Colab. run.ts in the
// same folder builds and installs it, and collects the results.
//
// The question: can the device of an owner commit and push to the Git host
// itself, so that the service does not have to read the notes?
//
// Its files are in the state folder of Vault Colab, which never syncs.
import { apiVersion, type DataAdapter, Modal, Notice, Platform, Plugin, requestUrl, Setting } from 'obsidian';
import { closeOff, type Progress, report, runTests, type Store, type Test } from '../spike-large/runner.ts';
import type { HttpRequest, HttpResponse } from './git-client.ts';
import type { Disk } from './libraries.ts';
import { type Env, type Host, hostTests, tests } from './tests.ts';

/** The address of the Mac where run.ts answers. The build sets it. */
declare const SERVER: string;

const sleep = (ms: number) => new Promise<void>((resolve) => window.setTimeout(resolve, ms));

/** requestUrl ignores the rules for other origins, but it has the full request and the full answer in memory. */
async function http(r: HttpRequest): Promise<HttpResponse> {
  const { 'Content-Type': contentType, ...headers } = r.headers;
  const body = r.body;
  const response = await requestUrl({
    url: r.url,
    method: r.method,
    contentType,
    // Without this, a host can compress a pack, and Obsidian does not always decompress it (Obsidian Git).
    headers: { 'Accept-Encoding': 'identity', ...headers },
    body: body && (body.byteLength === body.buffer.byteLength ? body.buffer : body.slice().buffer),
    throw: false,
  });
  return { status: response.status, headers: response.headers, body: new Uint8Array(response.arrayBuffer) };
}

function diskOf(adapter: DataAdapter): Disk {
  return {
    read: async (path) => {
      try {
        return new Uint8Array(await adapter.readBinary(path));
      } catch (e) {
        if (await adapter.exists(path)) throw e;
        return null;
      }
    },
    write: (path, data) => adapter.writeBinary(path, data.slice().buffer as ArrayBuffer),
    async stat(path) {
      const s = await adapter.stat(path);
      return s && { type: s.type === 'folder' ? 'dir' : 'file', size: s.size, mtimeMs: s.mtime };
    },
    async list(path) {
      const { files, folders } = await adapter.list(path);
      return [...files, ...folders].map((p) => p.slice(p.lastIndexOf('/') + 1));
    },
    mkdir: (path) => adapter.mkdir(path),
    remove: (path) => adapter.remove(path),
    async rmdir(path) {
      const { files, folders } = await adapter.list(path);
      if (files.length + folders.length > 0)
        throw Object.assign(new Error(`ENOTEMPTY: ${path}`), { code: 'ENOTEMPTY' });
      // Without `recursive`, Obsidian on desktop also rejects an empty folder.
      await adapter.rmdir(path, true);
    },
  };
}

export default class GitSpike extends Plugin {
  private busy = false;

  override async onload() {
    this.addCommand({ id: 'run', name: 'Run, or continue after a crash', callback: () => void this.run(null) });
    this.addCommand({
      id: 'run-host',
      name: 'Run against a repo of your own (asks for a token)',
      callback: () => new HostModal(this, (host) => void this.run(host)).open(),
    });
    this.addCommand({ id: 'show', name: 'Show the results', callback: () => void this.showResults() });
    this.addCommand({ id: 'clear', name: 'Delete its files and its results', callback: () => void this.clear() });
    this.app.workspace.onLayoutReady(() => void this.afterCrash());
  }

  /** Only shows a message. If the test continues automatically, it can close Obsidian at each start. */
  private async afterCrash(): Promise<void> {
    const store = await this.store('progress');
    const progress = await store.load();
    const cut = progress && closeOff(progress);
    if (!progress || !cut) return;
    await store.save(progress);
    new Notice(
      `Git test: Obsidian closed during "${cut.id}"${cut.stage ? ` (${cut.stage})` : ''}. This result is recorded. Run the test again to continue.`,
      0,
    );
  }

  private get adapter(): DataAdapter {
    return this.app.vault.adapter;
  }

  private async workFolder(): Promise<string> {
    const vaultColab = `${this.app.vault.configDir}/plugins/vault-colab`;
    const folder = (await this.adapter.exists(vaultColab))
      ? `${vaultColab}/state/git-spike`
      : `${this.manifest.dir}/work`;
    let path = '';
    for (const part of folder.split('/')) {
      path = path ? `${path}/${part}` : part;
      if (!(await this.adapter.exists(path))) await this.adapter.mkdir(path);
    }
    return folder;
  }

  private async store(name: string): Promise<Store> {
    const file = `${await this.workFolder()}/${name}.json`;
    return {
      load: async () =>
        (await this.adapter.exists(file)) ? (JSON.parse(await this.adapter.read(file)) as Progress) : null,
      save: async (progress) => {
        await this.adapter.write(file, JSON.stringify(progress));
        // The Mac also gets the results, because the phone can crash and not
        // start again. The connection to the Mac can be missing.
        const post = requestUrl({ url: `${SERVER}/results`, method: 'POST', body: JSON.stringify(progress) });
        await Promise.race([
          post.then(
            () => null,
            () => null,
          ),
          sleep(3_000),
        ]);
      },
    };
  }

  private async run(host: Host | null): Promise<void> {
    if (this.busy) return;
    // Without the Mac, all the tests fail, and the next run does not do them again.
    if (!host && !(await this.reachesMac())) {
      new Notice(
        'Git test: no connection to the Mac. Start "npm run spike:git" there, and use the same network.',
        15_000,
      );
      return;
    }
    this.busy = true;
    const notice = new Notice('Git test', 0);
    // If the screen goes dark, the app stops. That looks like a crash.
    const awake = await navigator.wakeLock?.request('screen').catch(() => null);
    try {
      const env: Env = {
        http,
        mac: SERVER,
        disk: diskOf(this.adapter),
        folder: await this.workFolder(),
        device: () => this.device(),
        run: Date.now().toString(36),
      };
      const store = await this.store(host ? 'progress-host' : 'progress');
      // Each run against a host is new. If not, its branches have the names of an earlier run.
      if (host) await this.forget('progress-host');
      const list: Test[] = host ? hostTests(env, host) : tests(env);
      const progress = await runTests(list, store, (text) =>
        notice.setMessage(`Git test. Keep Obsidian open.\n${text}`),
      );
      new ResultsModal(this, report(progress)).open();
    } catch (e) {
      new Notice(`Git test stopped: ${e instanceof Error ? e.message : String(e)}`, 0);
    } finally {
      notice.hide();
      await awake?.release().catch(() => undefined);
      this.busy = false;
    }
  }

  private reachesMac(): Promise<boolean> {
    const ping = requestUrl(`${SERVER}/ping`).then(
      () => true,
      () => false,
    );
    return Promise.race([ping, sleep(5_000).then(() => false)]);
  }

  private async device() {
    return {
      obsidian: apiVersion,
      android: Platform.isAndroidApp,
      ios: Platform.isIosApp,
      browser: navigator.userAgent,
      memoryGb: (navigator as Navigator & { deviceMemory?: number }).deviceMemory,
      compressionStream: typeof CompressionStream !== 'undefined',
      webAssembly: typeof WebAssembly !== 'undefined',
      nodeBuffer: 'Buffer' in globalThis,
      origin: location.origin,
    };
  }

  private async showResults(): Promise<void> {
    const texts: string[] = [];
    for (const name of ['progress', 'progress-host']) {
      const progress = await (await this.store(name)).load();
      if (progress) texts.push(report(progress));
    }
    new ResultsModal(this, texts.join('\n\n') || 'There are no results.').open();
  }

  private async forget(name: string): Promise<void> {
    const file = `${await this.workFolder()}/${name}.json`;
    if (await this.adapter.exists(file)) await this.adapter.remove(file);
  }

  private async clear(): Promise<void> {
    if (this.busy) return;
    await this.adapter.rmdir(await this.workFolder(), true);
    new Notice('Git test: its files and results are deleted.');
  }
}

/** The token is only in memory. The plugin does not store it and does not send it to the Mac. */
class HostModal extends Modal {
  constructor(plugin: Plugin, run: (host: Host) => void) {
    super(plugin.app);
    const host: Host = { url: '', username: '', token: '' };
    this.setTitle('Git test with a repo of your own');
    this.contentEl.createEl('p', {
      text: 'Use a test repo that contains only a README, and a token that can write only to this repo. The test makes branches that start with "vault-colab-spike-" and deletes them. It sends 24 MiB. The token is not stored.',
    });
    const text = (name: string, key: keyof Host, placeholder: string) =>
      new Setting(this.contentEl).setName(name).addText((input) => {
        input.setPlaceholder(placeholder).onChange((v) => {
          host[key] = v.trim();
        });
        if (key === 'token') input.inputEl.type = 'password';
      });
    text('Address', 'url', 'https://github.com/you/test.git');
    text('Username', 'username', 'you');
    text('Token', 'token', '');
    new Setting(this.contentEl).addButton((b) =>
      b
        .setButtonText('Run')
        .setCta()
        .onClick(() => {
          if (!/^https:\/\/[^/]+\/.+/.test(host.url)) return void new Notice('Enter an https address.');
          this.close();
          run(host);
        }),
    );
  }
}

class ResultsModal extends Modal {
  constructor(plugin: Plugin, text: string) {
    super(plugin.app);
    this.setTitle('Git test');
    const pre = this.contentEl.createEl('pre', { text });
    pre.setCssStyles({ whiteSpace: 'pre-wrap', userSelect: 'text', fontSize: 'var(--font-smaller)' });
    const copy = this.contentEl.createEl('button', { text: 'Copy' });
    copy.addEventListener('click', () => {
      void navigator.clipboard.writeText(text).then(() => new Notice('Copied.'));
    });
  }
}
