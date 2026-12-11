import type { EditorState } from '@codemirror/state';
import { gitBlobSha } from '@vault-colab/shared';
import { editorInfoField, type MarkdownFileInfo, MarkdownView, Notice, Platform } from 'obsidian';
import { t } from '../i18n/index.ts';
import { liveEditor } from '../live/editor.ts';
import { type EndReason, LiveManager, type LiveNote } from '../live/manager.ts';
import { LiveManagers } from '../live/managers.ts';
import { liveRefused, liveUser } from '../live/user.ts';
import { liveStatusText } from '../status.ts';
import type { AdapterState } from './adapters.ts';
import type { Core } from './core.ts';

// Live co-editing in Obsidian (design doc: Live co-editing): the editor
// extension that makes an open Markdown note live, one live manager per
// service, the base a note keeps for when it leaves live, and the status of
// the active note: in the status bar, or on a phone in the note's header.

export class LiveNotes {
  private readonly core: Core;
  private readonly state: AdapterState;
  private readonly el: HTMLElement;
  private readonly managers: LiveManagers;
  /** Live editor bindings, told of renames: a note renamed while live follows to its new name at once. */
  private readonly renameListeners = new Set<(from: string) => void>();
  /** Mobile: an icon in the active note's header while it is live; tapping it says who else is in it. */
  private action: { view: MarkdownView; el: HTMLElement; text: string } | null = null;

  constructor(core: Core, state: AdapterState, el: HTMLElement) {
    this.core = core;
    this.state = state;
    this.el = el;
    const remote = (service: string) => core.settings.remoteSessions[service];
    // One live manager per service: home under '', a peer's under its name.
    this.managers = new LiveManagers(
      (service) =>
        new LiveManager({
          serviceUrl: () => (service ? (remote(service)?.url ?? '') : core.api.baseUrl),
          token: () => (service ? (remote(service)?.token ?? null) : core.settings.token),
          // At a peer, others see jenny@jennys-server, in the colour she has at home.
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
      // obsidian.d.ts and this file see @codemirror/state's typings twice, as CJS and ESM.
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

  /** The live note open at a vault path, if any. */
  find(path: string): LiveNote | null {
    return this.managers.find(path);
  }

  /** A file was renamed in the vault: a live note there follows it. */
  renamed(oldPath: string): void {
    for (const listener of [...this.renameListeners]) listener(oldPath);
  }

  /** The app came back to the foreground, or online; `fresh` drops the sockets and opens them anew. */
  wake(fresh: boolean): void {
    this.managers.wake(fresh);
  }

  /** For unloading: every live note closes, and the header icon goes. */
  close(): void {
    this.managers.closeAll();
    this.action?.el.remove();
  }

  /**
   * The live note for a vault path, when it is a Markdown note in one of this
   * vault's mounts and the service lets it be live; rejects when the service
   * can't be reached, so the editor tries again.
   */
  private async acquire(path: string): Promise<LiveNote | null> {
    const { settings, services } = this.core;
    if (!settings.live || !settings.token || !path.toLowerCase().endsWith('.md')) return null;
    if (!this.core.currentVault()) await this.core.refreshMe();
    const mount = this.core.mountOf(path);
    if (!mount) return null;
    const remote = services.remoteOf(mount.id)?.service;
    try {
      // A folder from a peer service: live there, with a session there.
      if (remote) await services.ensureSession(remote);
      const note = await this.managers.get(remote?.name ?? '').open(mount.id, mount.mountPath, path);
      this.render();
      return note;
    } catch (e) {
      // Refused by the service: not live. Out of reach: the editor tries again later.
      if (liveRefused(e)) return null;
      throw e;
    }
  }

  /**
   * The last text a note had in common with others: what it had with its
   * live document when it left live, or else its text at the last Sync now.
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

  /** The status of the active note: live, read only, and who else is in it. */
  render(): void {
    const path = this.core.app.workspace.getActiveFile()?.path;
    const text = liveStatusText(path ? this.managers.find(path) : null);
    this.el.setText(text ? `● ${text}` : '');
    // Obsidian mobile has no status bar: the note's header carries it there.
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
