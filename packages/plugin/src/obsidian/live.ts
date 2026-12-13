import type { EditorState } from '@codemirror/state';
import { gitBlobSha, isMarkdown } from '@vault-colab/shared';
import { editorInfoField, type MarkdownFileInfo, MarkdownView, Notice, Platform } from 'obsidian';
import { t } from '../i18n/index.ts';
import { liveEditor } from '../live/editor.ts';
import { type EndReason, LiveManager, type LiveNote } from '../live/manager.ts';
import { LiveManagers } from '../live/managers.ts';
import { liveRefused, liveUser } from '../live/user.ts';
import { liveStatusText } from '../status.ts';
import type { AdapterState } from './adapters.ts';
import type { Core } from './core.ts';

// Live co-editing in Obsidian (design doc: Live co-editing). This includes the
// editor extension that makes an open Markdown note live, and one live manager
// for each service. It also includes the base that a note keeps for the end of
// its live state, and the status of the active note. The status is in the
// status bar, or on a phone in the header of the note.

export class LiveNotes {
  private readonly core: Core;
  private readonly state: AdapterState;
  private readonly el: HTMLElement;
  private readonly managers: LiveManagers;
  /** Functions of the live editor bindings that run after a rename. Thus a live note gets its new name immediately. */
  private readonly renameListeners = new Set<(from: string) => void>();
  /**
   * Mobile: an icon in the header of the active note while it is live. When the
   * user taps it, it shows who else is in the note.
   */
  private action: { view: MarkdownView; el: HTMLElement; text: string } | null = null;

  constructor(core: Core, state: AdapterState, el: HTMLElement) {
    this.core = core;
    this.state = state;
    this.el = el;
    const remote = (service: string) => core.settings.remoteSessions[service];
    // One live manager for each service: '' is the key of the home service, and its name is the key of a peer.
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
        }),
    );
    core.onForget(() => this.managers.closeAll());
  }

  /** The editor extension that makes open notes live. */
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
      rememberBase: (path, text) => this.rememberBase(path, text),
      onWake: (listener) => this.managers.onWake(listener),
      onRename: (listener) => {
        this.renameListeners.add(listener);
        return () => this.renameListeners.delete(listener);
      },
    });
  }

  /** The live note that is open at a vault path, or null. */
  find(path: string): LiveNote | null {
    return this.managers.find(path);
  }

  /** The user renamed a file in the vault. A live note at that path gets the new path. */
  renamed(oldPath: string): void {
    for (const listener of [...this.renameListeners]) listener(oldPath);
  }

  /** The app is in the foreground or online again. `fresh` closes the sockets and opens new ones. */
  wake(fresh: boolean): void {
    this.managers.wake(fresh);
  }

  /** Runs when the plugin unloads: all the live notes close, and the header icon goes away. */
  close(): void {
    this.managers.closeAll();
    this.action?.el.remove();
  }

  /**
   * The live note for a vault path. The path must be a Markdown note in one of
   * the mounts of this vault, and the service must accept it. Rejects when
   * there is no connection to the service. Then the editor tries again.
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
      // If the service rejects the note, it is not live. If there is no connection, the editor tries again later.
      if (liveRefused(e)) return null;
      throw e;
    }
  }

  /**
   * The last text that a note had in common with other devices. This is the
   * text of its live document at the end of its live state, or its text at the
   * last Sync now.
   */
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

  /** Shows the status of the active note: live, read only, and the other users who are in it. */
  render(): void {
    const path = this.core.app.workspace.getActiveFile()?.path;
    const text = liveStatusText(path ? this.managers.find(path) : null);
    this.el.setText(text ? `● ${text}` : '');
    // Obsidian mobile has no status bar. There, the header of the note shows the status.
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
