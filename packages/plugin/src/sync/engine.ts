import {
  type ChangeOp,
  classify,
  conflictPath,
  gitBlobSha,
  ignoreMatcher,
  isValidRelPath,
  type SyncAction,
  type TreeFile,
} from '@vault-colab/shared';
import { ApiError, toBase64 } from '../api.ts';
import { Incoming } from './incoming.ts';
import { isTextPath, mergeText, type ParseYaml } from './merge.ts';
import type {
  BaseEntry,
  FileStore,
  LocalFile,
  MountContext,
  MountResult,
  MountState,
  PauseReason,
  StateStore,
  SyncApi,
} from './types.ts';

interface ScannedFile extends LocalFile {
  /** Mount path. */
  mountPath: string;
  sha: string;
}

/** A change to send, plus what the base becomes once it is accepted. */
interface PlannedPush {
  /** The change, without its content: that goes on when it is sent. */
  op: ChangeOp;
  /**
   * Its new content: bytes in hand, or a vault path to read when sending, with
   * the sha the scan found there. A large file is read only then, one at a time.
   */
  content?: Uint8Array | { from: string; sha: string };
  /** New base entries keyed by mount path; null removes the entry. */
  base: Record<string, BaseEntry | null>;
}

/**
 * Larger than one piece: downloaded in several, never merged, so without base
 * content, and kept out of memory where that is possible.
 */
const isLarge = (m: MountContext, size: number) => size > m.limits.pieceBytes;

/** The bytes of new content a planned change will send. */
const weight = (p: PlannedPush): number => (p.content ? (p.base[p.op.path]?.size ?? 0) : 0);
const MAX_ATTEMPTS = 4;

function emptyResult(): MountResult {
  return {
    pulled: 0,
    pushed: 0,
    deletedLocally: 0,
    merged: 0,
    conflicts: [],
    replaced: [],
    skipped: [],
    refusedPaths: [],
    caseCollisions: [],
    readOnlyChanges: 0,
    noPush: 0,
    changedLocally: [],
    gone: false,
    paused: null,
  };
}

/** The service's answers that pause a mount without touching local files. */
const PAUSES = new Set<string>(['share_broken', 'branch_missing']);
const pauseOf = (e: unknown): PauseReason | null =>
  e instanceof ApiError && e.status === 409 && PAUSES.has(e.code) ? (e.code as PauseReason) : null;
const isCaseCollision = (e: unknown) =>
  e instanceof ApiError && e.status === 409 && e.code === 'case_collision' && e.paths.length > 0;
/**
 * A file changed again in the working copy between this run's tree read and
 * its blob read: the blob is no longer the mount's. A newer tree has the new one.
 */
const isStaleBlob = (e: unknown) => e instanceof ApiError && e.status === 404 && e.code === 'blob_not_in_mount';
/**
 * A local file changed after the scan, as while its new version was
 * downloaded: nothing is written over it, and the next attempt scans again.
 */
class LocalChangedError extends Error {}
/**
 * A file changed on the remote meanwhile, or an upload the service no longer
 * holds, as after its restart: the run starts over, and uploads again.
 */
const isRetry = (e: unknown) =>
  e instanceof ApiError && e.status === 409 && (e.code === 'conflict' || e.code === 'upload_missing');
/** 409 when the repo is already known to be `no_push`, 502 when this very push was refused. */
const isNoPush = (e: unknown) => e instanceof ApiError && e.code === 'no_push';

/**
 * The three-way sync of one mount (design doc: Sync algorithm). Pulls are
 * recorded as they happen, so a retry after a 409 only redoes what is left.
 */
export class SyncEngine {
  private readonly fs: FileStore;
  private readonly api: SyncApi;
  private readonly state: StateStore;
  private readonly parseYaml: ParseYaml;
  private readonly now: () => Date;
  /**
   * Large files as last hashed, by vault path. One that waits to be sent is in
   * no base yet, and would be read and hashed again at every sync.
   */
  private readonly hashed = new Map<string, BaseEntry>();

  constructor(
    fs: FileStore,
    api: SyncApi,
    state: StateStore,
    parseYaml: ParseYaml,
    now: () => Date = () => new Date(),
  ) {
    this.fs = fs;
    this.api = api;
    this.state = state;
    this.parseYaml = parseYaml;
    this.now = now;
  }

  async syncMount(mount: MountContext): Promise<MountResult> {
    let m = mount;
    const result = emptyResult();
    const st: MountState = (await this.state.load(m.id)) ?? { head: null, files: {} };
    /** Nothing synced on this device yet: no head and no base. */
    const firstSync = st.head === null && Object.keys(st.files).length === 0;
    const incoming = this.incoming(m);
    await incoming.recover(this.recordPlaced(m, st));
    let renames = [...m.renames];
    /** Mount paths the service refused as case collisions; left alone for this run. */
    const blocked = new Set<string>();

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      let tree: Awaited<ReturnType<SyncApi['tree']>>;
      try {
        tree = await this.api.tree(m.id);
      } catch (e) {
        if (e instanceof ApiError && e.status === 410) {
          await this.cleanUpGone(m, st, result);
          return result;
        }
        // The shared folder or the whole branch is missing: touch nothing until it is back.
        result.paused = pauseOf(e);
        if (result.paused) return result;
        throw e;
      }
      // The repo's ignore list, for this mount: left out like this device's own.
      const repoIgnored = ignoreMatcher(tree.ignore);
      m = { ...mount, exclude: (p) => mount.exclude(p) || repoIgnored(p.slice(mount.folder.length)) };
      const local = await this.scan(m, st, result);
      // Every path is checked before it reaches the disk, those from the
      // service too: one named `../x` would land outside the mount's folder.
      const refused = new Set<string>();
      const remote = new Map<string, TreeFile>();
      for (const f of tree.files) {
        if (isValidRelPath(f.path)) remote.set(f.path, f);
        else refused.add(f.path);
      }
      const pushes: PlannedPush[] = [];

      const open = renames.filter(([a, b]) => !blocked.has(a) && !blocked.has(b));
      const handled = this.planRenames(m, st, local, remote, open, pushes);
      const paths = new Set([...Object.keys(st.files), ...local.keys(), ...remote.keys()]);
      for (const path of paths) if (!isValidRelPath(path)) refused.add(path);
      result.refusedPaths = [...refused].map((p) => m.folder + p);
      /**
       * A blob was gone, as the working copy moved meanwhile, or a local file
       * changed under its download: the next attempt reads both sides again.
       */
      let stale = false;
      for (const path of paths) {
        if (refused.has(path)) continue;
        if (handled.has(path) || blocked.has(path) || result.skipped.includes(m.folder + path)) continue;
        // Ignored, or another mount's: the file and its base stay as they are, whatever the remote holds.
        if (m.exclude(m.folder + path)) continue;
        const base = st.files[path] ?? null;
        const loc = local.get(path) ?? null;
        const rem = remote.get(path) ?? null;
        // Larger than this device takes (a limit of its own, below the service's): not pulled, and left alone.
        if (rem && rem.size > m.maxFileBytes(m.folder + path)) {
          if (!result.skipped.includes(m.folder + path)) result.skipped.push(m.folder + path);
          continue;
        }
        // Live right now: the service writes it, and a later sync records the base once file and Git agree.
        // But a note that is new here and missing remotely goes out like any new file, live or not:
        // the live document writes only text that differs from the service's, and an empty new
        // note never does. Should both send it, one gets a conflict, and both end up the same.
        if (m.live(path) && (base || rem)) continue;
        let baseSha = base?.sha ?? null;
        // Renamed or deleted here right after typing in it live: the remote holds this device's own
        // live text, written after the last sync. That is nobody's edit, and must not win over the delete.
        if (!loc && rem && rem.sha !== baseSha && m.liveBase(path) === rem.sha) baseSha = rem.sha;
        let action = classify(baseSha, loc?.sha ?? null, rem?.sha ?? null);
        if (m.localWins(path) && loc && rem && (action === 'merge' || action === 'pull')) action = 'push-update';
        // A device joining the vault takes its settings and plugins (design doc: First sync on a
        // device): its own are an app's defaults, or another vault's, and a conflict copy of each
        // would go to every device.
        const replacing = firstSync && action === 'merge' && !base && m.vaultWinsOnFirstSync(path);
        if (replacing) action = 'pull';
        try {
          await this.apply(m, st, result, pushes, path, action, base, loc, rem);
          if (action === 'delete-local') await this.removeEmptied(m, result, path, remote);
          if (replacing && result.changedLocally.includes(m.folder + path)) result.replaced.push(m.folder + path);
        } catch (e) {
          if (!isStaleBlob(e) && !(e instanceof LocalChangedError)) throw e;
          stale = true;
        }
      }
      // Out of attempts with a file still stale: no error. The head stays unrecorded, so the
      // event or check for the working copy's move syncs again.
      const again = stale && attempt < MAX_ATTEMPTS;

      if (pushes.length === 0) {
        if (!stale) st.head = tree.head;
        await this.state.save(m.id, st);
        if (again) continue;
        if (!stale) await incoming.clear();
        return result;
      }
      const pushedBefore = result.pushed;
      try {
        await this.push(m, st, result, pushes);
        renames = [];
        if (stale) st.head = null;
        await this.state.save(m.id, st);
        if (again) continue;
        if (!stale) await incoming.clear();
        return result;
      } catch (e) {
        await this.state.save(m.id, st);
        if (isRetry(e) && attempt < MAX_ATTEMPTS) continue;
        // Two names that differ only in letter case: sync everything else, and name them.
        if (isCaseCollision(e) && attempt < MAX_ATTEMPTS) {
          for (const p of (e as ApiError).paths) {
            blocked.add(p);
            if (!result.caseCollisions.includes(m.folder + p)) result.caseCollisions.push(m.folder + p);
          }
          continue;
        }
        result.paused = pauseOf(e);
        if (result.paused) return result;
        // Design doc: "Push access lost". The pulls stand; the local changes
        // keep their old base, so the next sync offers them again.
        if (isNoPush(e)) {
          result.noPush = pushes.length - (result.pushed - pushedBefore);
          return result;
        }
        throw e;
      }
    }
    throw new Error('sync kept conflicting with remote changes; try again');
  }

  /** Step 1: list and hash local files, reusing the base hash when size and mtime match. */
  private async scan(m: MountContext, st: MountState, result: MountResult): Promise<Map<string, ScannedFile>> {
    const files = new Map<string, ScannedFile>();
    for (const f of await this.fs.list(m.folder)) {
      if (m.exclude(f.path)) continue;
      const mountPath = f.path.slice(m.folder.length).normalize('NFC');
      if (f.size > m.maxFileBytes(f.path)) {
        if (!result.skipped.includes(f.path)) result.skipped.push(f.path);
        continue;
      }
      const base = st.files[mountPath];
      const known = [base, this.hashed.get(f.path)].find((k) => k && k.size === f.size && k.mtime === f.mtime);
      const sha = known?.sha ?? (await gitBlobSha(await this.fs.read(f.path)));
      if (isLarge(m, f.size) && !known) this.hashed.set(f.path, { sha, size: f.size, mtime: f.mtime });
      if (base && sha === base.sha && base.mtime !== f.mtime)
        st.files[mountPath] = { sha, size: f.size, mtime: f.mtime };
      files.set(mountPath, { ...f, mountPath, sha });
    }
    return files;
  }

  /** A clean rename keeps the file's identity in history (design doc: Renames). */
  private planRenames(
    m: MountContext,
    st: MountState,
    local: Map<string, ScannedFile>,
    remote: Map<string, TreeFile>,
    renames: ReadonlyArray<readonly [string, string]>,
    pushes: PlannedPush[],
  ): Set<string> {
    const handled = new Set<string>();
    if (m.readOnly) return handled;
    for (const [from, to] of renames) {
      const base = st.files[from];
      const target = local.get(to);
      const remoteFrom = remote.get(from);
      if (!base || !target || local.has(from) || st.files[to] || remote.has(to)) continue;
      if (m.live(from) || m.live(to)) continue;
      if (m.exclude(m.folder + from) || m.exclude(m.folder + to)) continue;
      if (!remoteFrom || remoteFrom.sha !== base.sha || handled.has(from) || handled.has(to)) continue;
      const planned: PlannedPush = {
        op: { op: 'rename', from_path: from, path: to, sha: remoteFrom.sha },
        base: { [from]: null, [to]: { sha: target.sha, size: target.size, mtime: target.mtime } },
      };
      if (target.sha !== base.sha) planned.content = { from: target.path, sha: target.sha };
      pushes.push(planned);
      handled.add(from);
      handled.add(to);
    }
    return handled;
  }

  private async apply(
    m: MountContext,
    st: MountState,
    result: MountResult,
    pushes: PlannedPush[],
    path: string,
    action: SyncAction,
    base: BaseEntry | null,
    loc: ScannedFile | null,
    rem: TreeFile | null,
  ): Promise<void> {
    const vaultPath = m.folder + path;
    switch (action) {
      case 'none':
        return;
      case 'record-base':
        st.files[path] = { sha: loc!.sha, size: loc!.size, mtime: loc!.mtime };
        await this.keepBase(m, path, loc!.sha, () => this.fs.read(vaultPath));
        return;
      case 'drop-base':
        delete st.files[path];
        return;
      case 'pull': {
        const content = await this.fetch(m, path, rem!);
        await this.replace(m, st, path, loc, rem!, content);
        result.pulled++;
        result.changedLocally.push(vaultPath);
        return;
      }
      case 'delete-local': {
        await this.mustBeUnchanged(vaultPath, loc);
        await this.fs.remove(vaultPath);
        delete st.files[path];
        result.deletedLocally++;
        result.changedLocally.push(vaultPath);
        return;
      }
      case 'push-create':
      case 'push-update':
      case 'push-delete': {
        if (m.readOnly) {
          result.readOnlyChanges++;
          return;
        }
        if (action === 'push-delete') {
          pushes.push({ op: { op: 'delete', path, sha: rem!.sha }, base: { [path]: null } });
          return;
        }
        const entry = { sha: loc!.sha, size: loc!.size, mtime: loc!.mtime };
        const op: ChangeOp = rem === null ? { op: 'create', path } : { op: 'update', path, sha: rem.sha };
        if (loc!.size > m.limits.maxInlineBytes) {
          // Uploaded when sent, read from disk only then.
          pushes.push({ op, content: { from: vaultPath, sha: loc!.sha }, base: { [path]: entry } });
          await this.keepBase(m, path, loc!.sha, () => this.fs.read(vaultPath));
          return;
        }
        const content = await this.fs.read(vaultPath);
        pushes.push({ op, content, base: { [path]: entry } });
        await this.keepBase(m, path, loc!.sha, async () => content);
        return;
      }
      case 'merge':
        await this.merge(m, st, result, pushes, path, base, loc!, rem!);
        return;
    }
  }

  /**
   * The folders a deletion left empty, from the file's own up to the mount's, which stays. At once and
   * not after the run: where letter case doesn't count, a folder renamed from `notes` to `Notes` has to
   * go before the files of the new one come. A folder the service still has files in stays for them.
   */
  private async removeEmptied(
    m: MountContext,
    result: MountResult,
    path: string,
    remote: ReadonlyMap<string, TreeFile>,
  ): Promise<void> {
    for (let end = path.lastIndexOf('/'); end > 0; end = path.lastIndexOf('/', end - 1)) {
      const folder = path.slice(0, end);
      for (const p of remote.keys()) if (p.startsWith(`${folder}/`)) return;
      if (!(await this.fs.removeEmptyFolder(m.folder + folder))) return;
      result.changedLocally.push(m.folder + folder);
    }
  }

  private async merge(
    m: MountContext,
    st: MountState,
    result: MountResult,
    pushes: PlannedPush[],
    path: string,
    base: BaseEntry | null,
    loc: ScannedFile,
    rem: TreeFile,
  ): Promise<void> {
    const vaultPath = m.folder + path;
    // Null for a large file: it stays on disk, and is never merged.
    const localBytes = isLarge(m, loc.size) ? null : await this.fs.read(vaultPath);
    const remoteBytes = await this.fetch(m, path, rem);
    const baseBytes = base ? await this.state.readBase(base.sha) : new Uint8Array();

    if (!m.readOnly && isTextPath(path) && baseBytes && localBytes && remoteBytes) {
      const merged = mergeText(path, baseBytes, localBytes, remoteBytes, this.parseYaml);
      if (merged) {
        await this.mustBeUnchanged(vaultPath, loc);
        const stat = await this.fs.write(vaultPath, merged);
        const sha = await gitBlobSha(merged);
        pushes.push({
          op: { op: 'update', path, sha: rem.sha },
          content: merged,
          base: { [path]: { sha, size: stat.size, mtime: stat.mtime } },
        });
        await this.keepBase(m, path, sha, async () => merged);
        result.merged++;
        result.changedLocally.push(vaultPath);
        return;
      }
    }

    // Overlapping edits, binary files, read-only shares: the remote version
    // stays at the path and the local one becomes a conflict copy.
    await this.mustBeUnchanged(vaultPath, loc);
    let copy = conflictPath(path, m.username, this.now());
    for (let i = 1; (await this.fs.exists(m.folder + copy)) || st.files[copy]; i++) {
      copy = conflictPath(path, m.username, this.now(), i);
    }
    const copyPath = m.folder + copy;
    const copyStat = localBytes ? await this.fs.write(copyPath, localBytes) : await this.fs.copy(vaultPath, copyPath);
    try {
      // Checks again, since a large copy takes a while: one that is out of date already goes.
      await this.replace(m, st, path, loc, rem, remoteBytes);
    } catch (e) {
      if (e instanceof LocalChangedError) await this.fs.remove(copyPath);
      throw e;
    }
    result.conflicts.push(copyPath);
    result.changedLocally.push(vaultPath, copyPath);
    if (m.readOnly) return;
    pushes.push({
      op: { op: 'create', path: copy },
      content: localBytes && loc.size <= m.limits.maxInlineBytes ? localBytes : { from: copyPath, sha: loc.sha },
      base: { [copy]: { sha: loc.sha, size: copyStat.size, mtime: copyStat.mtime } },
    });
  }

  private incoming(m: MountContext): Incoming {
    return new Incoming(this.fs, m.incoming, m.folder);
  }

  /** A file from the service; null for a large one, which waits in pieces in the mount's folder for those. */
  private async fetch(m: MountContext, path: string, rem: TreeFile): Promise<Uint8Array | null> {
    const { sha, size } = rem;
    if (!isLarge(m, size)) return this.api.blob(m.id, sha);
    await this.incoming(m).download(sha, size, (offset) => {
      m.progress?.({ direction: 'receive', vaultPath: m.folder + path, done: offset, size });
      return this.api.blobPart(m.id, sha, offset, Math.min(m.limits.pieceBytes, size - offset));
    });
    return null;
  }

  /** What `fetch` answered in the place of the file the scan found, or of none, and its base. */
  private async replace(
    m: MountContext,
    st: MountState,
    path: string,
    loc: ScannedFile | null,
    rem: TreeFile,
    content: Uint8Array | null,
  ): Promise<void> {
    const vaultPath = m.folder + path;
    // After the download, which may take long enough to type in.
    const check = () => this.mustBeUnchanged(vaultPath, loc);
    if (content) {
      await check();
      const stat = await this.fs.write(vaultPath, content);
      st.files[path] = { sha: rem.sha, size: stat.size, mtime: stat.mtime };
      await this.keepBase(m, path, rem.sha, async () => content);
      return;
    }
    const replaced = loc && m.replacing?.(vaultPath);
    await this.incoming(m).place(rem.sha, path, check, this.recordPlaced(m, st));
    replaced?.();
  }

  /** The base of a downloaded file, on disk at once: what is recorded later than the file looks like an edit. */
  private recordPlaced(m: MountContext, st: MountState) {
    return async (path: string, sha: string, stat: LocalFile): Promise<void> => {
      st.files[path] = { sha, size: stat.size, mtime: stat.mtime };
      await this.state.save(m.id, st);
    };
  }

  /** Steps 5 and 7: send the changes in chunks within the limits, recording each accepted chunk. */
  private async push(m: MountContext, st: MountState, result: MountResult, pushes: PlannedPush[]): Promise<void> {
    let chunk: PlannedPush[] = [];
    let bytes = 0;
    const flush = async () => {
      if (chunk.length === 0) return;
      const { head } = await this.api.changes(m.id, { changes: chunk.map((p) => p.op) });
      for (const p of chunk) {
        for (const [path, entry] of Object.entries(p.base)) {
          if (entry) st.files[path] = entry;
          else delete st.files[path];
        }
      }
      st.head = head;
      result.pushed += chunk.length;
      chunk = [];
      bytes = 0;
    };
    // Small changes first, so that a note does not wait for a video.
    const large = pushes.filter((p) => weight(p) > m.limits.maxInlineBytes);
    const small = pushes.filter((p) => !large.includes(p));
    for (const p of [...small, ...large]) {
      const size = weight(p);
      const full = chunk.length >= m.limits.maxChangesPerCommit;
      // Deletions wait for what comes next: sent alone, they may empty a shared folder, which the service refuses.
      const heavy = bytes > 0 && bytes + size > m.limits.maxCommitBytes;
      const firstLarge = p === large[0] && chunk.some((c) => c.op.op !== 'delete');
      if (full || heavy || firstLarge) await flush();
      if (!(await this.attach(m, p))) continue;
      chunk.push(p);
      bytes += size;
    }
    await flush();
  }

  /**
   * Put a change's content on it: inline as base64, or, above the inline
   * limit, uploaded first and named by its sha (design doc: Commit request).
   * False when the file changed since the scan: the change is left for the
   * next sync, which the change starts.
   */
  private async attach(m: MountContext, p: PlannedPush): Promise<boolean> {
    const c = p.content;
    if (!c || p.op.op === 'delete') return true;
    delete p.content;
    const bytes = c instanceof Uint8Array ? c : await this.fs.read(c.from);
    if (bytes.byteLength <= m.limits.maxInlineBytes) {
      p.op = { ...p.op, content: toBase64(bytes) };
      return true;
    }
    const sha = await gitBlobSha(bytes);
    if (!(c instanceof Uint8Array) && sha !== c.sha) return false;
    const vaultPath = m.folder + p.op.path;
    await this.api.upload(m.id, sha, bytes, {
      pieceBytes: m.limits.pieceBytes,
      progress: (done) => m.progress?.({ direction: 'send', vaultPath, done, size: bytes.byteLength }),
    });
    p.op = { ...p.op, blob: sha };
    return true;
  }

  /** The share is gone (design doc: Share revoked or left). */
  private async cleanUpGone(m: MountContext, st: MountState, result: MountResult): Promise<void> {
    result.gone = true;
    const local = await this.scan(m, st, result);
    const dirty = [...local.values()].some((f) => st.files[f.mountPath]?.sha !== f.sha);
    const folder = m.folder.replace(/\/$/, '');
    if (folder !== '' && (await this.fs.exists(folder))) {
      if (dirty) {
        let target = `${folder} (unshared)`;
        for (let i = 2; await this.fs.exists(target); i++) target = `${folder} (unshared ${i})`;
        await this.fs.rename(folder, target);
      } else {
        await this.fs.removeFolder(folder);
      }
      result.changedLocally.push(folder);
    }
    await this.incoming(m).clear();
    await this.state.clear(m.id);
  }

  /** Right before overwriting or deleting a file, with no download in between: ends this attempt at it if it changed. */
  private async mustBeUnchanged(vaultPath: string, scanned: ScannedFile | null): Promise<void> {
    const now = await this.fs.stat(vaultPath);
    if (now?.size !== scanned?.size || now?.mtime !== scanned?.mtime) throw new LocalChangedError();
  }

  private async keepBase(
    m: MountContext,
    path: string,
    sha: string,
    content: () => Promise<Uint8Array>,
  ): Promise<void> {
    if (!isTextPath(path)) return;
    const bytes = await content();
    if (!isLarge(m, bytes.byteLength)) await this.state.writeBase(sha, bytes);
  }
}
