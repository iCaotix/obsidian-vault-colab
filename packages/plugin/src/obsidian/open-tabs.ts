import { type App, FileView, type TFile, type WorkspaceLeaf } from 'obsidian';

// A large download replaces a file with two moves (sync/incoming.ts). Obsidian
// sees that the old file goes away, and empties the tabs that show it, on all
// platforms (docs/large-files-plan.md, step 1). This code shows the new file in
// these tabs again.

/** On an iPad, Obsidian finds a new file after almost one second. */
const WAIT_MS = 5_000;
const CHECK_MS = 50;

/** Records the tabs that show a file. Call the returned function when the new file is there. */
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
        // The user closed the tab or opened a different file in it. Do not change it.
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
