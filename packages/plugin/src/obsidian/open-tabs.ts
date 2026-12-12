import { type App, FileView, type TFile, type WorkspaceLeaf } from 'obsidian';

// A large download takes its file's place by two moves (sync/incoming.ts).
// Obsidian sees the old file go and empties the tabs that show it, on every
// platform (docs/large-files-plan.md, step 1); these show the new one again.

/** Obsidian notices a file on an iPad after most of a second. */
const WAIT_MS = 5_000;
const CHECK_MS = 50;

/** Remembers the tabs that show a file; call the answer once the new file is there. */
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
    // The old one is still listed until Obsidian notices that it went.
    if (file && file !== old) {
      for (const { leaf, state } of tabs) {
        // Closed, or used for something else meanwhile: left alone.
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
