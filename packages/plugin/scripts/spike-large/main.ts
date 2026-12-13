// Step 1 of docs/large-files-plan.md: a test of large files in Obsidian on this
// device, primarily on an Android phone. It is a temporary plugin of its own
// and is not part of Vault Colab. run.ts in the same folder builds and installs
// it, and collects the results.
//
// Its large files are in the state folder of Vault Colab, which never syncs. If
// a crash leaves them in a different folder of the vault, the next start sends
// them and crashes Obsidian again.
import { sha1 } from '@noble/hashes/legacy.js';
import { gitBlobSha, toHex } from '@vault-colab/shared';
import { apiVersion, type DataAdapter, Modal, Notice, Platform, Plugin, requestUrl, type TFile } from 'obsidian';
import { closeOff, type Progress, report, runTests, type Store, type Test } from './runner.ts';

/** The address of the Mac where run.ts answers. The build sets it. */
declare const SERVER: string;

const MIB = 1024 * 1024;
const PIECE = 4 * MIB;
/** These files are in the root of the vault for a moment, to see if Obsidian finds them. */
const VISIBLE_IMAGE = 'large-files-spike.png';
const VISIBLE_FILE = 'large-files-spike.bin';
/** One gray pixel. */
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

const sleep = (ms: number) => new Promise<void>((resolve) => window.setTimeout(resolve, ms));
const round = (n: number) => Math.round(n * 10) / 10;

/** Random bytes, because compression has no effect on them. */
function randomPiece(size: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(size);
  for (let i = 0; i < size; i += 65_536) crypto.getRandomValues(out.subarray(i, Math.min(size, i + 65_536)));
  return out;
}

/** The JavaScript memory of the page in MB, if the browser gives it. Buffers can be outside this memory. */
function heapMb(): number | undefined {
  const memory = (performance as Performance & { memory?: { usedJSHeapSize: number } }).memory;
  return memory && Math.round(memory.usedJSHeapSize / MIB);
}

export default class LargeFilesSpike extends Plugin {
  private busy = false;

  override async onload() {
    this.addCommand({ id: 'run', name: 'Run, or continue after a crash', callback: () => void this.run(false) });
    this.addCommand({ id: 'run-500', name: 'Run, and include 500 MB', callback: () => void this.run(true) });
    this.addCommand({ id: 'show', name: 'Show the results', callback: () => void this.showResults() });
    this.addCommand({ id: 'clear', name: 'Delete its files and its results', callback: () => void this.clear() });
    this.app.workspace.onLayoutReady(() => void this.afterCrash());
  }

  /** Only shows a message. If the test continues automatically, it can close Obsidian at each start. */
  private async afterCrash(): Promise<void> {
    const store = await this.store();
    const progress = await store.load();
    const cut = progress && closeOff(progress);
    if (!progress || !cut) return;
    await store.save(progress);
    new Notice(
      `Large files test: Obsidian closed during "${cut.id}"${cut.stage ? ` (${cut.stage})` : ''}. This result is recorded. Run the test again to continue.`,
      0,
    );
  }

  // ------------------------------------------------------------ Locations

  private get adapter(): DataAdapter {
    return this.app.vault.adapter;
  }

  private async workFolder(): Promise<string> {
    const vaultColab = `${this.app.vault.configDir}/plugins/vault-colab`;
    const folder = (await this.adapter.exists(vaultColab))
      ? `${vaultColab}/state/large-files-spike`
      : `${this.manifest.dir}/work`;
    let path = '';
    for (const part of folder.split('/')) {
      path = path ? `${path}/${part}` : part;
      if (!(await this.adapter.exists(path))) await this.adapter.mkdir(path);
    }
    return folder;
  }

  private async store(): Promise<Store> {
    const file = `${await this.workFolder()}/progress.json`;
    return {
      load: async () =>
        (await this.adapter.exists(file)) ? (JSON.parse(await this.adapter.read(file)) as Progress) : null,
      save: async (progress) => {
        await this.adapter.write(file, JSON.stringify(progress));
        // The Mac also gets the results, because the phone can crash and not
        // start again. The connection to the Mac can be missing.
        await Promise.race([this.post('results', JSON.stringify(progress)).catch(() => null), sleep(3_000)]);
      },
    };
  }

  private post(path: string, body: string | ArrayBuffer) {
    return requestUrl({ url: `${SERVER}/${path}`, method: 'POST', body, contentType: 'application/octet-stream' });
  }

  /**
   * While Vault Colab syncs automatically, it sends the small files of this
   * test to all the devices. Its data.json tells if automatic sync is on.
   */
  private async vaultColabSyncs(): Promise<boolean> {
    const plugins = (this.app as typeof this.app & { plugins?: { enabledPlugins?: Set<string> } }).plugins;
    if (!plugins?.enabledPlugins?.has('vault-colab')) return false;
    const file = `${this.app.vault.configDir}/plugins/vault-colab/data.json`;
    if (!(await this.adapter.exists(file))) return false;
    const data = JSON.parse(await this.adapter.read(file)) as {
      autoSync?: boolean;
      autoSyncPause?: { until: number | null } | null;
    };
    const pausedForGood = data.autoSyncPause != null && data.autoSyncPause.until === null;
    return data.autoSync !== false && !pausedForGood;
  }

  // ------------------------------------------------------------ Commands

  private async run(with500: boolean): Promise<void> {
    if (this.busy) return;
    if (await this.vaultColabSyncs()) {
      new Notice(
        'Large files test: first run "Vault Colab: Pause automatic sync until you resume it". The pause of one hour is not sufficient.',
        15_000,
      );
      return;
    }
    this.busy = true;
    const notice = new Notice('Large files test', 0);
    // If the screen goes dark, the app stops. That looks like a crash.
    const awake = await navigator.wakeLock?.request('screen').catch(() => null);
    try {
      const folder = await this.workFolder();
      const progress = await runTests(this.tests(folder, with500), await this.store(), (text) =>
        notice.setMessage(`Large files test. Keep Obsidian open.\n${text}`),
      );
      await this.removeFiles(folder);
      new ResultsModal(this, report(progress)).open();
    } catch (e) {
      new Notice(`Large files test stopped: ${e instanceof Error ? e.message : String(e)}`, 0);
    } finally {
      notice.hide();
      await awake?.release().catch(() => undefined);
      this.busy = false;
    }
  }

  private async showResults(): Promise<void> {
    const progress = await (await this.store()).load();
    new ResultsModal(this, progress ? report(progress) : 'There are no results.').open();
  }

  private async clear(): Promise<void> {
    if (this.busy) return;
    const folder = await this.workFolder();
    await this.removeFiles(folder);
    await this.adapter.rmdir(folder, true);
    new Notice('Large files test: its files and results are deleted.');
  }

  private async removeFiles(folder: string): Promise<void> {
    for (const path of [VISIBLE_IMAGE, VISIBLE_FILE]) await this.removeIfThere(path);
    for (const path of (await this.adapter.list(folder)).files) {
      if (!path.endsWith('/progress.json')) await this.adapter.remove(path);
    }
  }

  private async removeIfThere(path: string): Promise<void> {
    if (await this.adapter.exists(path)) await this.adapter.remove(path);
  }

  // ------------------------------------------------------------ Tests: those that can close Obsidian are last

  private tests(folder: string, with500: boolean): Test[] {
    const net = (direction: 'send' | 'download', sizes: number[]) =>
      sizes.map(
        (mb): Test => ({
          id: `${direction}-${mb}`,
          title: `${direction} ${mb} MiB in one request`,
          run: () => (direction === 'send' ? this.send(mb) : this.download(mb)),
        }),
      );
    const whole = (mb: number): Test => ({
      id: `whole-${mb}`,
      title: `read ${mb} MiB in one step, as the plugin does now`,
      run: (stage) => this.readWhole(`${folder}/${mb}.bin`, mb, stage),
    });
    const pieces = (mb: number): Test[] => [
      {
        id: `write-pieces-${mb}`,
        title: `write ${mb} MiB in pieces`,
        timeoutMs: 10 * 60_000,
        run: () => this.writePieces(`${folder}/${mb}.bin`, mb),
      },
      {
        id: `read-stream-${mb}`,
        title: `read ${mb} MiB as a stream`,
        timeoutMs: 10 * 60_000,
        run: () => this.readStream(`${folder}/${mb}.bin`),
      },
    ];
    return [
      { id: 'device', title: 'this device', run: () => this.device() },
      ...pieces(100),
      { id: 'local-range', title: 'ask for a part of a local file', run: () => this.localRange(`${folder}/100.bin`) },
      { id: 'move', title: 'move files into and out of the vault', run: (stage) => this.move(folder, stage) },
      ...net('send', [4, 8, 16]),
      ...net('download', [4, 8, 16]),
      ...(with500 ? pieces(500) : []),
      whole(50),
      ...net('send', [50]),
      ...net('download', [50]),
      whole(100),
      ...net('send', [100]),
      ...net('download', [100]),
      // As in the plan: many small requests, one after the other, for one file of 100 MiB.
      {
        id: 'send-100-by-4',
        title: 'send 100 MiB in pieces of 4',
        timeoutMs: 10 * 60_000,
        run: (stage) => this.sendPieces(`${folder}/100.bin`, 100, 4, stage),
      },
      ...[4, 8, 16].map(
        (by): Test => ({
          id: `download-100-by-${by}`,
          title: `download 100 MiB in pieces of ${by}`,
          timeoutMs: 10 * 60_000,
          run: () => this.downloadPieces(`${folder}/download.bin`, 100, by),
        }),
      ),
    ];
  }

  private async device() {
    const reached = await Promise.race([
      requestUrl(`${SERVER}/ping`).then(
        () => true,
        () => false,
      ),
      sleep(5_000).then(() => false),
    ]);
    return {
      obsidian: apiVersion,
      android: Platform.isAndroidApp,
      ios: Platform.isIosApp,
      browser: navigator.userAgent,
      memoryGb: (navigator as Navigator & { deviceMemory?: number }).deviceMemory,
      heapMb: heapMb(),
      reachesMac: reached,
      work: await this.workFolder(),
    };
  }

  /**
   * Adds pieces to one file and hashes each piece. The sha goes into an
   * adjacent file, to make sure that a read is correct.
   */
  private async writePieces(path: string, mb: number) {
    await this.removeIfThere(path);
    const hash = sha1.create();
    let writing = 0;
    let hashing = 0;
    let slowest = 0;
    for (let left = mb * MIB; left > 0; left -= PIECE) {
      const piece = randomPiece(Math.min(PIECE, left));
      let from = performance.now();
      hash.update(piece);
      hashing += performance.now() - from;
      from = performance.now();
      if (left === mb * MIB) await this.adapter.writeBinary(path, piece.buffer);
      else await this.adapter.appendBinary(path, piece.buffer);
      const took = performance.now() - from;
      writing += took;
      slowest = Math.max(slowest, took);
    }
    const size = (await this.adapter.stat(path))?.size;
    await this.adapter.write(`${path}.sha`, toHex(hash.digest()));
    return {
      sizeRight: size === mb * MIB,
      size,
      writeMs: Math.round(writing),
      slowestPieceMs: Math.round(slowest),
      hashMs: Math.round(hashing),
    };
  }

  private async readStream(path: string) {
    const from = performance.now();
    const response = await fetch(this.adapter.getResourcePath(path));
    if (!response.body) throw new Error(`no stream, status ${response.status}`);
    const reader = response.body.getReader();
    const hash = sha1.create();
    let [chunks, bytes, largest, hashing, heap] = [0, 0, 0, 0, 0];
    let firstMs: number | null = null;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      firstMs ??= performance.now() - from;
      chunks++;
      bytes += value.byteLength;
      largest = Math.max(largest, value.byteLength);
      const start = performance.now();
      hash.update(value);
      hashing += performance.now() - start;
      heap = Math.max(heap, heapMb() ?? 0);
    }
    const expected = (await this.adapter.exists(`${path}.sha`)) ? await this.adapter.read(`${path}.sha`) : null;
    return {
      shaRight: expected === null ? 'not known' : toHex(hash.digest()) === expected,
      mib: round(bytes / MIB),
      chunks,
      largestChunkKib: Math.round(largest / 1024),
      firstChunkMs: firstMs && Math.round(firstMs),
      hashMs: Math.round(hashing),
      heapMb: heap || undefined,
    };
  }

  /** Tells if a range of a local file contains the correct data. On Android, it can contain the start of the file. */
  private async localRange(path: string) {
    const offset = 8 * MIB;
    const take = async (headers: Record<string, string>, at: number) => {
      const response = await fetch(this.adapter.getResourcePath(path), { headers });
      const reader = response.body!.getReader();
      const out: number[] = [];
      let seen = 0;
      while (out.length < 64) {
        const { done, value } = await reader.read();
        if (done) break;
        if (seen + value.byteLength > at)
          out.push(...value.subarray(Math.max(0, at - seen), Math.max(0, at - seen) + 64 - out.length));
        seen += value.byteLength;
      }
      await reader.cancel();
      return { bytes: out.join(), status: response.status, range: response.headers.get('content-range') };
    };
    const ranged = await take({ range: `bytes=${offset}-${offset + PIECE - 1}` }, 0);
    const start = await take({}, 0);
    const right = await take({}, offset);
    return {
      status: ranged.status,
      contentRange: ranged.range,
      holds:
        ranged.bytes === right.bytes
          ? 'the correct part'
          : ranged.bytes === start.bytes
            ? 'the start of the file'
            : 'neither',
    };
  }

  /**
   * From the hidden folder into the vault, out, into it again with an open tab,
   * and to the path of an existing file.
   */
  private async move(folder: string, stage: (name: string) => Promise<void>) {
    const { vault, workspace } = this.app;
    const events: string[] = [];
    const from = performance.now();
    const watch = (['create', 'modify', 'delete', 'rename'] as const).map((name) =>
      vault.on(name as 'create', (f) => {
        if (f.path === VISIBLE_IMAGE || f.path === VISIBLE_FILE)
          events.push(`${name} ${f.path.slice(-3)} ${Math.round(performance.now() - from)}`);
      }),
    );
    const noticed = async (path: string): Promise<number | 'never'> => {
      const start = performance.now();
      while (performance.now() - start < 10_000) {
        if (vault.getFileByPath(path)) return Math.round(performance.now() - start);
        await sleep(50);
      }
      return 'never';
    };
    const image = Uint8Array.from(atob(PNG), (c) => c.charCodeAt(0)).buffer;
    const leaf = workspace.getLeaf('tab');
    try {
      for (const path of [VISIBLE_IMAGE, VISIBLE_FILE, `${folder}/old`, `${folder}/new`])
        await this.removeIfThere(path);

      await stage('image into the vault');
      await this.adapter.writeBinary(`${folder}/new`, image);
      await this.adapter.rename(`${folder}/new`, VISIBLE_IMAGE);
      const noticedMs = await noticed(VISIBLE_IMAGE);

      await stage('replace it with its tab open');
      let tab: unknown = 'not tested';
      if (noticedMs !== 'never') {
        await leaf.openFile(vault.getFileByPath(VISIBLE_IMAGE)!);
        await this.adapter.writeBinary(`${folder}/new`, image);
        const start = performance.now();
        await this.adapter.rename(VISIBLE_IMAGE, `${folder}/old`);
        await this.adapter.rename(`${folder}/new`, VISIBLE_IMAGE);
        const gapMs = round(performance.now() - start);
        await sleep(3_000);
        const file = (leaf.view as typeof leaf.view & { file?: TFile | null }).file;
        tab = { gapMs, view: leaf.view.getViewType(), file: file?.path ?? null };
      }

      await stage('move to the path of an existing file');
      await this.adapter.writeBinary(`${folder}/new`, new ArrayBuffer(10));
      const onto = await this.adapter.rename(`${folder}/new`, VISIBLE_IMAGE).then(
        async () => `replaced, ${(await this.adapter.stat(VISIBLE_IMAGE))?.size} bytes`,
        (e) => `refused: ${e instanceof Error ? e.message : String(e)}`,
      );

      await stage('a file of 8 MiB, read as a stream in the visible vault');
      const written = await this.writePieces(`${folder}/visible.bin`, 8);
      await this.adapter.rename(`${folder}/visible.bin`, VISIBLE_FILE);
      const read = await this.readStream(VISIBLE_FILE);
      const sizeRight = written.sizeRight && read.mib === 8;
      return { noticedMs, tab, onto, visibleStream: { sizeRight, chunks: read.chunks }, events };
    } finally {
      for (const ref of watch) vault.offref(ref);
      leaf.detach();
      await this.removeIfThere(VISIBLE_IMAGE);
      await this.removeIfThere(VISIBLE_FILE);
    }
  }

  private async readWhole(path: string, mb: number, stage: (name: string) => Promise<void>) {
    if ((await this.adapter.stat(path))?.size !== mb * MIB) {
      await stage('write it in pieces');
      await this.writePieces(path, mb);
    }
    await stage('readBinary');
    let from = performance.now();
    const bytes = new Uint8Array(await this.adapter.readBinary(path));
    const readMs = Math.round(performance.now() - from);
    await stage('gitBlobSha');
    from = performance.now();
    await gitBlobSha(bytes);
    return { sizeRight: bytes.byteLength === mb * MIB, readMs, hashMs: Math.round(performance.now() - from) };
  }

  private async send(mb: number) {
    const body = new Uint8Array(mb * MIB);
    const part = randomPiece(MIB);
    for (let i = 0; i < mb; i++) body.set(part, i * MIB);
    const from = performance.now();
    const response = await this.post('sink', body.buffer);
    const { received } = response.json as { received: number };
    return { arrived: received === body.byteLength, mibPerS: round((mb * 1000) / (performance.now() - from)) };
  }

  private async sendPieces(path: string, mb: number, by: number, stage: (name: string) => Promise<void>) {
    if ((await this.adapter.stat(path))?.size !== mb * MIB) {
      await stage('write it in pieces');
      await this.writePieces(path, mb);
    }
    await stage('readBinary');
    const bytes = new Uint8Array(await this.adapter.readBinary(path));
    await stage('send');
    const took: number[] = [];
    let arrived = 0;
    for (let at = 0; at < bytes.byteLength; at += by * MIB) {
      const from = performance.now();
      const response = await this.post('sink', bytes.slice(at, at + by * MIB).buffer);
      arrived += (response.json as { received: number }).received;
      took.push(performance.now() - from);
    }
    const total = took.reduce((a, b) => a + b, 0);
    return { arrived: arrived === bytes.byteLength, mibPerS: round((mb * 1000) / total), ...times(took) };
  }

  /** The code writes each piece to the file before it asks for the next one. */
  private async downloadPieces(path: string, mb: number, by: number) {
    await this.removeIfThere(path);
    const took: number[] = [];
    let writing = 0;
    for (let left = mb; left > 0; left -= by) {
      const from = performance.now();
      const { arrayBuffer } = await requestUrl(`${SERVER}/bytes/${Math.min(by, left) * MIB}`);
      const got = performance.now();
      took.push(got - from);
      if (left === mb) await this.adapter.writeBinary(path, arrayBuffer);
      else await this.adapter.appendBinary(path, arrayBuffer);
      writing += performance.now() - got;
    }
    const sizeRight = (await this.adapter.stat(path))?.size === mb * MIB;
    const total = took.reduce((a, b) => a + b, 0);
    return { sizeRight, mibPerS: round((mb * 1000) / total), ...times(took), writeMs: Math.round(writing) };
  }

  private async download(mb: number) {
    const from = performance.now();
    const response = await requestUrl(`${SERVER}/bytes/${mb * MIB}`);
    const right = response.arrayBuffer.byteLength === mb * MIB;
    return { sizeRight: right, mibPerS: round((mb * 1000) / (performance.now() - from)) };
  }
}

/** The time for each piece. This shows a slow first piece, or pieces that become slower. */
function times(ms: readonly number[]) {
  const sorted = [...ms].sort((a, b) => a - b);
  return {
    firstMs: Math.round(ms[0] ?? 0),
    medianMs: Math.round(sorted[sorted.length >> 1] ?? 0),
    slowestMs: Math.round(sorted.at(-1) ?? 0),
    lastMs: Math.round(ms.at(-1) ?? 0),
  };
}

class ResultsModal extends Modal {
  private readonly text: string;

  constructor(plugin: Plugin, text: string) {
    super(plugin.app);
    this.text = text;
  }

  override onOpen() {
    this.setTitle('Large files test');
    const pre = this.contentEl.createEl('pre', { text: this.text });
    pre.setCssStyles({ whiteSpace: 'pre-wrap', userSelect: 'text', fontSize: 'var(--font-smaller)' });
    const copy = this.contentEl.createEl('button', { text: 'Copy' });
    copy.addEventListener('click', () => {
      void navigator.clipboard.writeText(this.text).then(() => new Notice('Copied.'));
    });
  }
}
