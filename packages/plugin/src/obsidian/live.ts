import type { EditorState } from '@codemirror/state';
import { gitBlobSha, isMarkdown } from '@vault-collab/shared';
import { editorInfoField, type MarkdownFileInfo, MarkdownView, Notice, Platform } from 'obsidian';
import { t } from '../i18n/index.ts';
import { liveEditor } from '../live/editor.ts';
import { type EndReason, LiveManager, type LiveNote } from '../live/manager.ts';
import { LiveManagers } from '../live/managers.ts';
import { liveRefused, liveUser } from '../live/user.ts';
import { liveStatusText } from '../status.ts';
import type { AdapterState } from './adapters.ts';
import type { Core } from './core.ts';
import { saveEditors } from './open-tabs.ts';

// Live co-editing in Obsidian (docs/design/live-editing.md). The status of the
// active note is in the status bar, or on a phone in the header of the note.

export class LiveNotes {
  private readonly core: Core;
  private readonly state: AdapterState;
  private readonly el: HTMLElement;
  private readonly managers: LiveManagers;
  private readonly syncSoon: () => void;
  /** A live note gets its new name immediately after a rename. */
  private readonly renameListeners = new Set<(from: string) => void>();
  /** The write of a renamed note into its file, until it is complete. */
  private writing: Promise<void> = Promise.resolve();
  /** Mobile: an icon in the header of the active note while it is live. A tap shows who else is in the note. */
  private action: { view: MarkdownView; el: HTMLElement; text: string } | null = null;

  constructor(core: Core, state: AdapterState, el: HTMLElement, syncSoon: () => void) {
    this.core = core;
    this.state = state;
    this.el = el;
    this.syncSoon = syncSoon;
    const remote = (service: string) => core.settings.remoteSessions[service];
    // '' is the key of the home service, and its name is the key of a peer.
    this.managers = new LiveManagers(
      (service) =>
        new LiveManager({
          serviceUrl: () => (service ? (remote(service)?.url ?? '') : core.api.baseUrl),
          token: () => (service ? (remote(service)?.token ?? null) : core.settings.token),
          // At a peer, other users see jenny@jennys-server, in the color that the user has at home.
          user: () =>
            liveUser((service && remote(service)?.username) || core.settings.username, core.settings.username),
          live: (mountId, path) => core.services.live(mountId, path),
          ended: (note, reason) => this.ended(note, reason),
          changed: () => this.render(),
          conflict: (note, copy) => new Notice(t('live.conflict', { path: note.path, copy }), 15_000),
        }),
    );
    core.onForget(() => this.managers.closeAll());
  }

  editorExtension() {
    return liveEditor({
      // obsidian.d.ts and this file use the types of @codemirror/state in two forms, CJS and ESM.
      fileOf: (state: EditorState) =>
        (state.field(editorInfoField as never, false) as MarkdownFileInfo | undefined)?.file?.path ?? null,
      acquire: (path) => this.acquire(path),
      release: (note) => {
        this.managers.release(note);
        this.render();
      },
      baseText: (path) => this.baseText(path),
      syncFirst: (path) => void this.syncFirst(path),
      rememberBase: (path, text) => this.rememberBase(path, text),
      onWake: (listener) => this.managers.onWake(listener),
      onRename: (listener) => {
        this.renameListeners.add(listener);
        return () => this.renameListeners.delete(listener);
      },
    });
  }

  find(path: string): LiveNote | null {
    return this.managers.find(path);
  }

  /**
   * Obsidian writes the text of an editor into the file some seconds after an
   * edit. For a renamed note, that is too late: the note is new at its path, and
   * the sync sends the file. The service then gets an old text from the sync and
   * the text of the editor from the live note, which is a conflict.
   */
  renamed(path: string, oldPath: string): void {
    const write = saveEditors(this.core.app, [path]).catch(() => undefined);
    this.writing = Promise.all([this.writing, write]).then(() => undefined);
    for (const listener of [...this.renameListeners]) listener(oldPath);
  }

  /** Resolves when the files of the renamed notes contain the text of their editors. */
  written(): Promise<void> {
    return this.writing;
  }

  /** `fresh` closes the sockets and opens new ones. */
  wake(fresh: boolean): void {
    this.managers.wake(fresh);
  }

  close(): void {
    this.managers.closeAll();
    this.action?.el.remove();
  }

  /**
   * Null if the path is not a Markdown note in a mount, or if the service rejects
   * it. Rejects when there is no connection to the service. Then the editor tries
   * again.
   */
  private async acquire(path: string): Promise<LiveNote | null> {
    const { settings, services } = this.core;
    if (!settings.live || !settings.token || !isMarkdown(path)) return null;
    if (!this.core.currentVault()) await this.core.refreshMe();
    const mount = this.core.mountOf(path);
    if (!mount) return null;
    const remote = services.remoteOf(mount.id)?.service;
    try {
      // A folder from a peer service is live at that service, with a session there.
      if (remote) await services.ensureSession(remote);
      const note = await this.managers.get(remote?.name ?? '').open(mount.id, mount.mountPath, path);
      this.render();
      return note;
    } catch (e) {
      if (liveRefused(e)) return null;
      throw e;
    }
  }

  /** The text at the end of its live state, or at the last Sync now. */
  private async baseText(path: string): Promise<string | null> {
    const mount = this.core.mountOf(path);
    if (!mount) return null;
    const sha = this.core.settings.liveBases[path] ?? (await this.state.load(mount.id))?.files[mount.mountPath]?.sha;
    const bytes = sha ? await this.state.readBase(sha) : null;
    if (!bytes) return null;
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      return null;
    }
  }

  /** The sync reads the file. Thus the text of the editors must be in the file. */
  private async syncFirst(path: string): Promise<void> {
    await saveEditors(this.core.app, [path]).catch(() => undefined);
    this.syncSoon();
  }

  private async rememberBase(path: string, text: string): Promise<void> {
    const bytes = new TextEncoder().encode(text);
    const sha = await gitBlobSha(bytes);
    await this.state.writeBase(sha, bytes);
    this.core.settings.liveBases[path] = sha;
    await this.core.saveSettings();
  }

  private ended(note: LiveNote, reason: EndReason): void {
    if (reason === 'gone') new Notice(t('live.gone', { path: note.path }));
    if (reason === 'revoked') new Notice(t('live.revoked', { path: note.path }));
    this.render();
  }

  render(): void {
    const path = this.core.app.workspace.getActiveFile()?.path;
    const text = liveStatusText(path ? this.managers.find(path) : null);
    this.el.setText(text ? `● ${text}` : '');
    if (Platform.isMobile) this.renderAction(text);
  }

  private renderAction(text: string): void {
    const view = this.core.app.workspace.getActiveViewOfType(MarkdownView);
    if (this.action && (!text || this.action.view !== view)) {
      this.action.el.remove();
      this.action = null;
    }
    if (!text || !view) return;
    if (!this.action) {
      const action = { view, el: null as unknown as HTMLElement, text };
      action.el = view.addAction('users', text, () => new Notice(action.text));
      this.action = action;
    }
    this.action.text = text;
    this.action.el.setAttribute('aria-label', text);
  }
}
