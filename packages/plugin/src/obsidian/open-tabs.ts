import { type App, FileView, TextFileView, type TFile, type WorkspaceLeaf } from 'obsidian';

// A large download replaces a file with two moves (sync/incoming.ts). Obsidian
// sees that the old file goes away, and empties the tabs that show it.

/** On some devices, Obsidian finds a new file only after some time. */
const WAIT_MS = 5_000;
const CHECK_MS = 50;

/** Call the returned function when the new file is there. */
export function keepTabs(app: App, path: string): () => void {
  const old = app.vault.getFileByPath(path);
  const tabs: { leaf: WorkspaceLeaf; state: unknown }[] = [];
  app.workspace.iterateAllLeaves((leaf) => {
    if (old && leaf.view instanceof FileView && leaf.view.file === old) {
      tabs.push({ leaf, state: leaf.getEphemeralState() });
    }
  });
  return () => {
    if (tabs.length > 0) void reopen(app, path, old, tabs);
  };
}

async function reopen(
  app: App,
  path: string,
  old: TFile | null,
  tabs: readonly { leaf: WorkspaceLeaf; state: unknown }[],
): Promise<void> {
  for (let waited = 0; waited < WAIT_MS; waited += CHECK_MS) {
    const file = app.vault.getFileByPath(path);
    // Obsidian lists the old file until it finds that the file went away.
    if (file && file !== old) {
      for (const { leaf, state } of tabs) {
        // The user closed the tab or opened a different file in it.
        if (leaf.view.getViewType() !== 'empty' || !isOpen(app, leaf)) continue;
        await leaf.openFile(file, { active: false, eState: state as Record<string, unknown> }).catch(() => undefined);
      }
      return;
    }
    await new Promise((r) => window.setTimeout(r, CHECK_MS));
  }
}

function isOpen(app: App, leaf: WorkspaceLeaf): boolean {
  let found = false;
  app.workspace.iterateAllLeaves((l) => {
    if (l === leaf) found = true;
  });
  return found;
}

/** Writes the text of the open editors into the files. Obsidian does this some seconds after an edit. */
export async function saveEditors(app: App, paths: readonly string[]): Promise<void> {
  const views: TextFileView[] = [];
  app.workspace.iterateAllLeaves(({ view }) => {
    if (view instanceof TextFileView && view.file && paths.includes(view.file.path)) views.push(view);
  });
  for (const view of views) await view.save();
}
