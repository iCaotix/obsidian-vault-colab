import type { HeldDeletions } from '../settings.ts';
import type { MountResult } from '../sync/types.ts';
import type { Core } from './core.ts';
import { HeldDeletionsModal } from './modals/held-deletions.ts';

// docs/design/sync.md, Deletions. The device asks before it sends many
// deletions, or deletions that make a shared folder empty. Until the user
// answers, automatic sync stops.

export interface DeletionAnswers {
  approved: ReadonlySet<string>;
  restore: ReadonlySet<string>;
}

export interface DeletionParts {
  syncNow(): Promise<void>;
  /** What the user can do to end the share of this folder. Null if the folder is not shared any more. */
  endShare(folder: string): { label: string; run: () => Promise<boolean> } | null;
  changed(): void;
}

export class Deletions {
  private readonly core: Core;
  private readonly parts: DeletionParts;
  private approved = new Set<string>();
  private restore = new Set<string>();
  private asking = false;

  constructor(core: Core, parts: DeletionParts) {
    this.core = core;
    this.parts = parts;
  }

  /** For one sync. The answers apply only to that sync. If it does not complete, the next sync asks again. */
  take(): DeletionAnswers {
    const answers = { approved: this.approved, restore: this.restore };
    this.approved = new Set();
    this.restore = new Set();
    return answers;
  }

  /** After each sync of all the mounts. */
  async synced(results: readonly MountResult[]): Promise<void> {
    const paths = results.flatMap((r) => r.heldDeletions);
    const emptiedShares = results.flatMap((r) => r.emptiedShares);
    const held: HeldDeletions | null = paths.length > 0 || emptiedShares.length > 0 ? { paths, emptiedShares } : null;
    this.core.settings.heldDeletions = held;
    await this.core.saveSettings();
    this.parts.changed();
    if (held) void this.ask();
  }

  /** Opens the dialog for the held deletions. A shared folder that would become empty is first. */
  async ask(): Promise<void> {
    const held = this.core.settings.heldDeletions;
    if (!held || this.asking) return;
    this.asking = true;
    try {
      const share = held.emptiedShares[0];
      const end = share ? this.parts.endShare(share.folder) : null;
      const shown = share ? share.paths : held.paths;
      const emptied = share ? { folder: share.folder, endLabel: end?.label ?? null } : null;
      const answer = await new HeldDeletionsModal(this.core.app, shown, emptied).ask();
      if (answer === null) return;
      if (answer === 'end-share' && !(await end!.run())) return;
      if (answer === 'delete') for (const p of held.paths) this.approved.add(p);
      if (answer === 'restore') {
        for (const p of held.paths) this.restore.add(p);
        for (const s of held.emptiedShares) for (const p of s.paths) this.restore.add(p);
      }
      this.core.settings.heldDeletions = null;
      await this.core.saveSettings();
      this.parts.changed();
    } finally {
      this.asking = false;
    }
    await this.parts.syncNow();
  }
}
