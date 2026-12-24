import {
  type ChangeOp,
  caseCollisions,
  classify,
  conflictPath,
  gitBlobSha,
  ignoreMatcher,
  isInFolder,
  isValidRelPath,
  type SyncAction,
  type TreeFile,
} from '@vault-collab/shared';
import { ApiError } from '../api-error.ts';
import { toBase64 } from '../base64.ts';
import { BlobGroups } from './batch.ts';
import { FileError, withFileErrors } from './files.ts';
import { Incoming } from './incoming.ts';
import { isGitignore, isTextPath, mergeText, type ParseYaml } from './merge.ts';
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

interface ListedFile extends LocalFile {
  mountPath: string;
}

interface ScannedFile extends ListedFile {
  sha: string;
}

interface PlannedPush {
  /** Without its content. The content is added when the plugin sends the change. */
  op: ChangeOp;
  /**
   * The bytes, or a vault path with the sha from the scan. The sync reads a large
   * file only when it sends the file, one file at a time.
   */
  content?: Uint8Array | { from: string; sha: string };
  /** New base entries by mount path, after the service accepts the change. Null removes the entry. */
  base: Record<string, BaseEntry | null>;
}

/**
 * The sync downloads such a file in pieces and never merges it. Thus the file
 * has no base content, and it stays out of memory where this is possible.
 */
const isLarge = (m: MountContext, size: number) => size > m.limits.pieceBytes;

/** The number of bytes of new content. */
const weight = (p: PlannedPush): number => (p.content ? (p.base[p.op.path]?.size ?? 0) : 0);
const MAX_ATTEMPTS = 4;
/** A .gitignore can be in a folder of a different one. */
const MAX_RULE_ROUNDS = 5;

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
    failed: [],
    changedLocally: [],
    heldDeletions: [],
    emptiedShares: [],
    gone: false,
    paused: null,
  };
}

/** The time for a pulled file. Without a value, it gets the time of the write. */
const dateOf = (m: MountContext, path: string, rem: TreeFile): number | undefined =>
  m.keepsDate(path) ? rem.mtime : undefined;

/** The change with the time of the file on this device. The system can give a time with a fraction. */
function withDate({ op, base }: PlannedPush): ChangeOp {
  const mtime = Math.floor(base[op.path]?.mtime ?? 0);
  return op.op === 'delete' || mtime <= 0 ? op : { ...op, mtime };
}

/** The answers of the service that pause a mount. The sync does not change local files. */
const PAUSES = new Set<string>(['share_broken', 'branch_missing']);
const pauseOf = (e: unknown): PauseReason | null =>
  e instanceof ApiError && e.status === 409 && PAUSES.has(e.code) ? (e.code as PauseReason) : null;
const isCaseCollision = (e: unknown) =>
  e instanceof ApiError && e.status === 409 && e.code === 'case_collision' && e.paths.length > 0;
/**
 * A file changed in the working copy after this run read the tree and before it
 * read the blob. A newer tree has the new blob.
 */
const isStaleBlob = (e: unknown) => e instanceof ApiError && e.status === 404 && e.code === 'blob_not_in_mount';
/** The sync does not write over the file, and the next attempt scans again. */
class LocalChangedError extends Error {}
/**
 * A file changed on the remote side, or the service does not have an upload, for
 * example after its restart. The run starts again and uploads again.
 */
const isRetry = (e: unknown) =>
  e instanceof ApiError && e.status === 409 && (e.code === 'conflict' || e.code === 'upload_missing');
/** For a file or folder, or for a file in a folder. */
const isFailed = (result: MountResult, vaultPath: string) => result.failed.some((f) => isInFolder(f, vaultPath));
function fail(result: MountResult, vaultPath: string): void {
  if (!result.failed.includes(vaultPath)) result.failed.push(vaultPath);
}

/**
 * The sync of one mount (docs/design/sync.md, Sync algorithm). The engine
 * records each pull immediately. Thus a retry after a 409 does only the
 * remaining work.
 */
export class SyncEngine {
  private readonly fs: FileStore;
  private readonly api: SyncApi;
  private readonly state: StateStore;
  private readonly parseYaml: ParseYaml;
  private readonly now: () => Date;
  /**
   * The hashes of large files, by vault path. A file that waits for its upload is
   * not in a base. Without this map, each sync reads and hashes it again.
   */
  private readonly hashed = new Map<string, BaseEntry>();
  /** The answers of the service about ignored files, by mount. They apply to one version of the rules. */
  private readonly gitignored = new Map<number, { rules: string; answers: Map<string, boolean> }>();
  /** The small files to pull, for each attempt of a mount sync. */
  private readonly groups = new WeakMap<MountContext, BlobGroups>();

  constructor(
    fs: FileStore,
    api: SyncApi,
    state: StateStore,
    parseYaml: ParseYaml,
    now: () => Date = () => new Date(),
  ) {
    this.fs = withFileErrors(fs);
    this.api = api;
    this.state = state;
    this.parseYaml = parseYaml;
    this.now = now;
  }

  async syncMount(mount: MountContext): Promise<MountResult> {
    let m = mount;
    const result = emptyResult();
    const st: MountState = (await this.state.load(m.id)) ?? { head: null, files: {} };
    const firstSync = st.head === null && Object.keys(st.files).length === 0;
    const incoming = this.incoming(m);
    await incoming.recover(this.recordPlaced(m, st));
    let renames = [...m.renames];
    let ruleRounds = 0;
    /** Mount paths with a case collision, in the repo or together with a local file. */
    const blocked = new Set<string>();
    const collision = (path: string) => {
      if (!result.caseCollisions.includes(m.folder + path)) result.caseCollisions.push(m.folder + path);
    };

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      let tree: Awaited<ReturnType<SyncApi['tree']>>;
      try {
        tree = await this.api.tree(m.id);
      } catch (e) {
        if (e instanceof ApiError && e.status === 410) {
          await this.cleanUpGone(m, st, result);
          return result;
        }
        // The shared folder or the full branch is missing. Do not change files until it is there again.
        result.paused = pauseOf(e);
        if (result.paused) return result;
        throw e;
      }
      const repoIgnored = ignoreMatcher(tree.ignore);
      m = { ...mount, exclude: (p) => mount.exclude(p) || repoIgnored(p.slice(mount.folder.length)) };
      result.failed = [];
      // Also examine the paths from the service before a write to the disk: a
      // path with the name `../x` goes outside the folder of the mount.
      const refused = new Set<string>();
      const remote = new Map<string, TreeFile>();
      for (const f of tree.files) {
        if (isValidRelPath(f.path)) remote.set(f.path, f);
        else refused.add(f.path);
      }
      // The files of a different Git client can have such names. A file system
      // that ignores letter case has only one file of the group. The missing file
      // is not a deletion.
      for (const p of caseCollisions(tree.files.map((f) => f.path)).flat()) {
        blocked.add(p);
        if (!m.exclude(m.folder + p)) collision(p);
      }
      const listed = await this.list(m, result);
      const ignored = await this.askIgnored(m, tree.gitignore ?? null, listed, remote);
      // The service must know a new .gitignore before the device sends the files
      // that it ignores. Thus this file goes out alone, and the sync starts again.
      const rules =
        ruleRounds < MAX_RULE_ROUNDS ? await this.newRules(m, st, result, listed, remote, ignored, blocked) : [];
      const onlyRules = rules.length > 0;
      const local = await this.scan(
        m,
        st,
        result,
        // An ignored file that never synced stays unread, because it can be large.
        onlyRules ? rules : listed.filter((f) => !ignored.has(f.mountPath) || st.files[f.mountPath]),
      );
      const pushes: PlannedPush[] = [];
      // Content that comes to this device at a path where it was not before. A
      // local file with this content that the sync deletes only moved.
      const arriving = new Set([...remote.values()].filter((f) => st.files[f.path]?.sha !== f.sha).map((f) => f.sha));

      const open = renames.filter(([a, b]) => !blocked.has(a) && !blocked.has(b));
      const handled = onlyRules
        ? new Set<string>()
        : await this.planRenames(m, st, result, local, remote, open, pushes);
      const paths = new Set(onlyRules ? local.keys() : [...Object.keys(st.files), ...local.keys(), ...remote.keys()]);
      for (const path of paths) if (!isValidRelPath(path)) refused.add(path);
      result.refusedPaths = [...refused].map((p) => m.folder + p);
      /** A blob or a local file changed during this attempt. The next attempt reads the two sides again. */
      let stale = false;
      const wanted = [...paths].flatMap((path) => {
        const rem = remote.get(path);
        if (!rem || isLarge(m, rem.size) || refused.has(path) || handled.has(path) || blocked.has(path)) return [];
        if (isFailed(result, m.folder + path)) return [];
        if (rem.sha === st.files[path]?.sha || rem.sha === local.get(path)?.sha) return [];
        return m.exclude(m.folder + path) ? [] : [rem];
      });
      this.groups.set(m, new BlobGroups(this.api, m.id, wanted));
      for (const path of paths) {
        if (refused.has(path)) continue;
        if (handled.has(path) || blocked.has(path) || result.skipped.includes(m.folder + path)) continue;
        // The file and its base do not change, for all remote contents.
        if (m.exclude(m.folder + path)) continue;
        // The device cannot read the file. This is not a deletion.
        if (isFailed(result, m.folder + path)) continue;
        const base = st.files[path] ?? null;
        const loc = local.get(path) ?? null;
        const rem = remote.get(path) ?? null;
        // The limit of this device can be lower than the limit of the service.
        if (rem && rem.size > m.maxFileBytes(m.folder + path)) {
          if (!result.skipped.includes(m.folder + path)) result.skipped.push(m.folder + path);
          continue;
        }
        // The note is live now. The service writes it, and a later sync records
        // the base when the file and Git are the same.
        //
        // But if a note is new here and is not on the remote side, the sync
        // sends it as a usual new file. The live document writes only text that
        // is different from the text of the service. This is never true for an
        // empty new note. If the sync and the live document send the note at the
        // same time, one gets a conflict, and the result is the same text.
        if (m.live(path) && (base || rem)) continue;
        let baseSha = base?.sha ?? null;
        // The live text that the service wrote after the last sync of this
        // device is not an edit, on either side. Thus it must not have priority
        // over a deletion:
        // - This user renamed or deleted the note immediately after they typed
        //   in it live. The remote side contains the live text.
        // - A different user deleted the note after the live state ended. The
        //   disk of this device contains the live text.
        const liveBase = m.liveBase(path);
        if (!loc && rem && rem.sha !== baseSha && liveBase === rem.sha) baseSha = rem.sha;
        if (loc && !rem && loc.sha !== baseSha && liveBase === loc.sha) baseSha = loc.sha;
        let action = classify(baseSha, loc?.sha ?? null, rem?.sha ?? null);
        if (action === 'push-delete' && m.deletions.restore(path)) action = 'pull';
        if (m.localWins(path) && loc && rem && (action === 'merge' || action === 'pull')) action = 'push-update';
        // A device that joins the vault accepts the settings and plugins of the
        // vault (docs/design/sync.md, First sync on a device). Without this
        // rule, all the devices get a conflict copy of each file.
        const replacing = firstSync && action === 'merge' && !base && m.vaultWinsOnFirstSync(path);
        if (replacing) action = 'pull';
        // As an untracked file in Git: a different user deleted it, and this device changed it.
        if (action === 'push-create' && ignored.has(path)) {
          delete st.files[path];
          continue;
        }
        try {
          await this.apply(m, st, result, pushes, path, action, base, loc, rem, arriving);
          if (action === 'delete-local' || action === 'drop-base') await this.removeEmptied(m, result, path, remote);
          if (replacing && result.changedLocally.includes(m.folder + path)) result.replaced.push(m.folder + path);
        } catch (e) {
          if (e instanceof FileError) {
            fail(result, m.folder + path);
            continue;
          }
          if (!isStaleBlob(e) && !(e instanceof LocalChangedError)) throw e;
          stale = true;
        }
      }
      // A file is still not current after the last attempt. This is not an
      // error. The engine does not record the head. Thus the event or the check
      // for this change of the working copy starts a new sync.
      const again = stale && attempt < MAX_ATTEMPTS;
      this.holdDeletions(m, remote, pushes, result);

      if (onlyRules) {
        ruleRounds++;
        try {
          await this.push(m, st, result, pushes);
          // With a state, the next sync is not the first one, if this one stops.
          if (!firstSync) await this.state.save(m.id, st);
          attempt--;
          continue;
        } catch (e) {
          if (isRetry(e)) continue;
          if (isCaseCollision(e)) {
            for (const p of (e as ApiError).paths) {
              blocked.add(p);
              collision(p);
            }
            continue;
          }
          result.paused = pauseOf(e);
          if (result.paused) return result;
          throw e;
        }
      }
      if (pushes.length === 0) {
        if (!stale) st.head = tree.head;
        await this.state.save(m.id, st);
        if (again) continue;
        // A large file that the device could not write stays there for the next sync.
        if (!stale && result.failed.length === 0) await incoming.clear();
        return result;
      }
      try {
        await this.push(m, st, result, pushes);
        renames = [];
        if (stale) st.head = null;
        await this.state.save(m.id, st);
        if (again) continue;
        // Without a deleted .gitignore, the files that it ignored go out.
        const freed = ignored.size > 0 && pushes.some(({ op }) => op.op === 'delete' && isGitignore(op.path));
        if (freed && ruleRounds++ < MAX_RULE_ROUNDS) {
          attempt--;
          continue;
        }
        if (!stale && result.failed.length === 0) await incoming.clear();
        return result;
      } catch (e) {
        await this.state.save(m.id, st);
        if (isRetry(e) && attempt < MAX_ATTEMPTS) continue;
        // Sync all the other files, and tell the user these names.
        if (isCaseCollision(e) && attempt < MAX_ATTEMPTS) {
          for (const p of (e as ApiError).paths) {
            blocked.add(p);
            collision(p);
          }
          continue;
        }
        result.paused = pauseOf(e);
        if (result.paused) return result;
        throw e;
      }
    }
    throw new Error('the sync had a conflict with remote changes at each attempt. Try again.');
  }

  private async list(m: MountContext, result: MountResult): Promise<ListedFile[]> {
    const failed = (path: string) => {
      // For a folder, a pattern of the ignore list can match only its files.
      if (!m.exclude(path) && !m.exclude(`${path}/x`)) fail(result, path.normalize('NFC'));
    };
    return (await this.fs.list(m.folder, failed))
      .filter((f) => !m.exclude(f.path))
      .map((f) => ({ ...f, mountPath: f.path.slice(m.folder.length).normalize('NFC') }));
  }

  /**
   * The files that the .gitignore files of the repo ignore. This is only possible
   * for a file that the service does not have, as for a tracked file in Git.
   */
  private async askIgnored(
    m: MountContext,
    rules: string | null,
    listed: readonly ListedFile[],
    remote: ReadonlyMap<string, TreeFile>,
  ): Promise<Set<string>> {
    if (rules === null) return new Set();
    const untracked = listed.map((f) => f.mountPath).filter((p) => !remote.has(p) && isValidRelPath(p));
    let known = this.gitignored.get(m.id);
    if (known?.rules !== rules) {
      known = { rules, answers: new Map() };
      this.gitignored.set(m.id, known);
    }
    const { answers } = known;
    const open = untracked.filter((p) => !answers.has(p));
    if (open.length > 0) {
      const ignored = new Set(await this.api.ignored(m.id, open));
      for (const p of open) answers.set(p, ignored.has(p));
    }
    return new Set(untracked.filter((p) => answers.get(p)));
  }

  /**
   * The .gitignore files that changed on this device, while there are files that
   * the service does not have and that they can ignore. A .gitignore in a
   * subfolder waits for those above it, because they can ignore its folder.
   */
  private async newRules(
    m: MountContext,
    st: MountState,
    result: MountResult,
    listed: readonly ListedFile[],
    remote: ReadonlyMap<string, TreeFile>,
    ignored: ReadonlySet<string>,
    blocked: ReadonlySet<string>,
  ): Promise<ListedFile[]> {
    if (m.readOnly) return [];
    if (!listed.some((f) => !remote.has(f.mountPath) && !isGitignore(f.mountPath))) return [];
    const candidates = listed.filter(
      (f) =>
        isGitignore(f.mountPath) &&
        isValidRelPath(f.mountPath) &&
        !ignored.has(f.mountPath) &&
        !blocked.has(f.mountPath),
    );
    const changed = [...(await this.scan(m, st, result, candidates)).values()].filter(
      ({ mountPath, sha }) => sha !== st.files[mountPath]?.sha && sha !== remote.get(mountPath)?.sha,
    );
    const folder = (f: ListedFile) => f.mountPath.slice(0, f.mountPath.lastIndexOf('/') + 1);
    return changed.filter((f) => !changed.some((other) => other !== f && folder(f).startsWith(folder(other))));
  }

  /** If the size and the mtime did not change, use the hash from the base. */
  private async scan(
    m: MountContext,
    st: MountState,
    result: MountResult,
    listed: readonly ListedFile[],
  ): Promise<Map<string, ScannedFile>> {
    const files = new Map<string, ScannedFile>();
    for (const f of listed) {
      const { mountPath } = f;
      if (f.size > m.maxFileBytes(f.path)) {
        if (!result.skipped.includes(f.path)) result.skipped.push(f.path);
        continue;
      }
      const base = st.files[mountPath];
      const known = [base, this.hashed.get(f.path)].find((k) => k && k.size === f.size && k.mtime === f.mtime);
      let sha = known?.sha;
      try {
        sha ??= await gitBlobSha(await this.fs.read(f.path));
      } catch (e) {
        if (!(e instanceof FileError)) throw e;
        fail(result, f.path.normalize('NFC'));
        continue;
      }
      if (isLarge(m, f.size) && !known) this.hashed.set(f.path, { sha, size: f.size, mtime: f.mtime });
      if (base && sha === base.sha && base.mtime !== f.mtime)
        st.files[mountPath] = { sha, size: f.size, mtime: f.mtime };
      files.set(mountPath, { ...f, sha });
    }
    return files;
  }

  /** A rename without other changes keeps the identity of the file in the history (docs/design/sync.md, Renames). */
  private async planRenames(
    m: MountContext,
    st: MountState,
    result: MountResult,
    local: Map<string, ScannedFile>,
    remote: Map<string, TreeFile>,
    renames: ReadonlyArray<readonly [string, string]>,
    pushes: PlannedPush[],
  ): Promise<Set<string>> {
    const handled = new Set<string>();
    if (m.readOnly) return handled;
    for (const [from, to] of renames) {
      const base = st.files[from];
      // The file still exists, but the device cannot read it. Its old path is not a deletion.
      if (base && !local.has(from) && isFailed(result, m.folder + to)) {
        handled.add(from);
        continue;
      }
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
      handled.add(from);
      handled.add(to);
      if (target.sha !== base.sha) {
        planned.content = { from: target.path, sha: target.sha };
        // Without the base content, the next edits on two devices cannot merge.
        try {
          if (!isLarge(m, target.size)) await this.keepBase(m, to, target.sha, () => this.fs.read(target.path));
        } catch (e) {
          if (!(e instanceof FileError)) throw e;
          fail(result, m.folder + to);
          continue;
        }
      }
      pushes.push(planned);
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
    arriving: ReadonlySet<string>,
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
        // A file that only moved comes again at its new path.
        if (arriving.has(loc!.sha)) await this.fs.remove(vaultPath);
        else await this.fs.trash(vaultPath);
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
   * Remove the folders that a deletion on the two sides made empty, up to the
   * folder of the mount, which stays. This occurs immediately and not after the run. Where letter case
   * has no effect, a rename from `notes` to `Notes` must remove the old folder
   * before the new files come.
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
      // For a folder, a pattern of the ignore list can match only its files.
      const excluded = (p: string) => m.exclude(p) || m.exclude(`${p}/x`);
      const { removed, gone } = await this.fs.removeEmptyFolder(m.folder + folder, excluded);
      result.changedLocally.push(...removed);
      if (!gone) return;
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
    // Null for a large file. It stays on the disk, and the sync never merges it.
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

    // Edits that overlap, binary files, read-only shares: the remote version
    // stays at the path, and the local version becomes a conflict copy.
    await this.mustBeUnchanged(vaultPath, loc);
    let copy = conflictPath(path, m.username, this.now());
    for (let i = 1; (await this.fs.exists(m.folder + copy)) || st.files[copy]; i++) {
      copy = conflictPath(path, m.username, this.now(), i);
    }
    const copyPath = m.folder + copy;
    const copyStat = await this.create(copyPath, () =>
      localBytes ? this.fs.write(copyPath, localBytes) : this.fs.copy(vaultPath, copyPath),
    );
    try {
      // This does a second check, because the copy of a large file takes some
      // time. If the copy is out of date, the sync removes it.
      await this.replace(m, st, path, loc, rem, remoteBytes);
    } catch (e) {
      // If the write stopped before its end, the copy is the only file with the local version.
      const only =
        e instanceof FileError &&
        (await this.mustBeUnchanged(vaultPath, loc).then(
          () => false,
          () => true,
        ));
      if (only) result.conflicts.push(copyPath);
      else if (e instanceof LocalChangedError || e instanceof FileError) await this.fs.remove(copyPath);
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

  /** Null for a large file, which waits in the download folder of the mount. */
  private async fetch(m: MountContext, path: string, rem: TreeFile): Promise<Uint8Array | null> {
    const { sha, size } = rem;
    if (!isLarge(m, size)) return (this.groups.get(m) ?? new BlobGroups(this.api, m.id, [])).blob(sha);
    const get = (offset: number) => {
      m.progress?.({ direction: 'receive', vaultPath: m.folder + path, done: offset, size });
      return this.api.blobPart(m.id, sha, offset, Math.min(m.limits.pieceBytes, size - offset));
    };
    await this.incoming(m).download(sha, size, get, dateOf(m, path, rem));
    return null;
  }

  /** Put the result of `fetch` at the position of the file that the scan found, or at a free path. */
  private async replace(
    m: MountContext,
    st: MountState,
    path: string,
    loc: ScannedFile | null,
    rem: TreeFile,
    content: Uint8Array | null,
  ): Promise<void> {
    const vaultPath = m.folder + path;
    // During a long download, the user can type in the file.
    const check = () => this.mustBeUnchanged(vaultPath, loc);
    if (content) {
      await check();
      const write = () => this.fs.write(vaultPath, content, dateOf(m, path, rem));
      const stat = await (loc ? write() : this.create(vaultPath, write));
      st.files[path] = { sha: rem.sha, size: stat.size, mtime: stat.mtime };
      await this.keepBase(m, path, rem.sha, async () => content);
      return;
    }
    const replaced = loc && m.replacing?.(vaultPath);
    await this.incoming(m).place(rem.sha, path, check, this.recordPlaced(m, st));
    replaced?.();
  }

  /**
   * If a new file is not complete, for example on a full disk, it must not look
   * like a file of the user. Immediately before this, the caller makes sure that
   * there is no file at the path.
   */
  private async create(vaultPath: string, write: () => Promise<LocalFile>): Promise<LocalFile> {
    try {
      return await write();
    } catch (e) {
      await this.fs.remove(vaultPath).catch(() => {});
      throw e;
    }
  }

  /** This must be immediate. If the record comes later than the file, the file looks like an edit. */
  private recordPlaced(m: MountContext, st: MountState) {
    return async (path: string, sha: string, stat: LocalFile): Promise<void> => {
      st.files[path] = { sha, size: stat.size, mtime: stat.mtime };
      await this.state.save(m.id, st);
    };
  }

  /**
   * Removes the deletions that wait for the answer of the user from `pushes`
   * (docs/design/sync.md, Deletions). Their bases stay. Thus each sync finds
   * them again until the user answers.
   */
  private holdDeletions(
    m: MountContext,
    remote: ReadonlyMap<string, TreeFile>,
    pushes: PlannedPush[],
    result: MountResult,
  ): void {
    const guard = m.deletions;
    const gone = new Set<string>();
    const added: string[] = [];
    const addedShas = new Set<string>();
    for (const { op, base } of pushes) {
      if (op.op === 'delete') gone.add(op.path);
      else if (op.op === 'rename') {
        gone.add(op.from_path);
        added.push(op.path);
      } else if (op.op === 'create') {
        added.push(op.path);
        const sha = base[op.path]?.sha;
        if (sha) addedShas.add(sha);
      }
    }
    const deletions = pushes.flatMap((p) => (p.op.op === 'delete' ? [p.op] : []));
    const held = new Set<string>();
    result.emptiedShares = [];
    for (const share of guard.shares) {
      const inShare = (p: string) => p.startsWith(share);
      const files = [...remote.keys()].filter(inShare);
      if (files.length === 0 || added.some(inShare) || files.some((f) => !gone.has(f))) continue;
      const paths = deletions.filter((d) => inShare(d.path)).map((d) => d.path);
      for (const p of paths) held.add(p);
      const folder = (m.folder + share).replace(/\/$/, '');
      result.emptiedShares.push({ folder, paths: paths.map((p) => m.folder + p) });
    }
    // A move is not a deletion. Without a rename event, it is a deletion and a
    // new file with the same content.
    const counted = deletions.filter((d) => !held.has(d.path) && !addedShas.has(d.sha) && !guard.approved(d.path));
    result.heldDeletions = counted.length > guard.limit ? counted.map((d) => m.folder + d.path) : [];
    if (result.heldDeletions.length > 0) for (const d of counted) held.add(d.path);
    if (held.size === 0) return;
    const kept = pushes.filter((p) => !(p.op.op === 'delete' && held.has(p.op.path)));
    pushes.splice(0, pushes.length, ...kept);
  }

  /** Record each part that the service accepts. */
  private async push(m: MountContext, st: MountState, result: MountResult, pushes: PlannedPush[]): Promise<void> {
    let chunk: PlannedPush[] = [];
    let bytes = 0;
    const flush = async () => {
      if (chunk.length === 0) return;
      const { head } = await this.api.changes(m.id, { changes: chunk.map(withDate) });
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
    // Small changes are first. Thus a note does not wait for a video.
    const large = pushes.filter((p) => weight(p) > m.limits.maxInlineBytes);
    const small = pushes.filter((p) => !large.includes(p));
    for (const p of [...small, ...large]) {
      // An upload is not in the request. Thus only inline content counts.
      const size = large.includes(p) ? 0 : weight(p);
      const full = chunk.length >= m.limits.maxChangesPerCommit;
      // Deletions wait for the next changes. If the sync sends only deletions,
      // they can make a shared folder empty, and the service rejects this.
      const heavy = bytes > 0 && bytes + size > m.limits.maxCommitBytes;
      const firstLarge = p === large[0] && chunk.some((c) => c.op.op !== 'delete');
      if (full || heavy || firstLarge) await flush();
      try {
        if (!(await this.attach(m, p))) continue;
      } catch (e) {
        if (!(e instanceof FileError)) throw e;
        fail(result, m.folder + p.op.path);
        continue;
      }
      chunk.push(p);
      bytes += size;
    }
    await flush();
  }

  /**
   * Content above the inline limit is uploaded first
   * (docs/design/large-files.md). Returns false when the file changed after the
   * scan. Then the change waits for the next sync, which the new edit starts.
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

  /** The share does not exist any more (docs/design/sync.md, Rules for edge cases, "A share is revoked or left"). */
  private async cleanUpGone(m: MountContext, st: MountState, result: MountResult): Promise<void> {
    result.gone = true;
    const folder = m.folder.replace(/\/$/, '');
    if (folder !== '' && (await this.fs.exists(folder))) {
      if (await this.hasOwnFiles(m, st)) {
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

  /**
   * True if the folder of the mount contains a file that the service does not
   * have as this device has it. This includes the files that never sync, for
   * example ignored files and files above the size limit.
   */
  private async hasOwnFiles(m: MountContext, st: MountState): Promise<boolean> {
    let unknown = false;
    const files = await this.fs.list(m.folder, () => {
      unknown = true;
    });
    if (unknown) return true;
    for (const f of files) {
      if (f.path.endsWith('/.DS_Store')) continue;
      const base = st.files[f.path.slice(m.folder.length).normalize('NFC')];
      if (base?.size !== f.size) return true;
      if (base.mtime === f.mtime) continue;
      try {
        if ((await gitBlobSha(await this.fs.read(f.path))) !== base.sha) return true;
      } catch (e) {
        if (e instanceof FileError) return true;
        throw e;
      }
    }
    return false;
  }

  /**
   * Use this immediately before you write over a file or delete it, with no
   * download between the two steps.
   */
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
