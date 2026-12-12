import { getIcon } from 'obsidian';
import { folderMarkRule } from '../folder-marks.ts';
import { sharedFolders } from '../shares.ts';
import type { Core } from './core.ts';

/** One's own folder shared with others, as on the folder menu's Share folder. */
export const SHARED_BY_YOU_ICON = 'share-2';
/** A folder someone else shares with the user. */
export const SHARED_WITH_YOU_ICON = 'users';

/** Marks the vault's shared folders in the file explorer, anew after each /me answer, until the session ends. */
export class FolderMarks {
  private readonly core: Core;
  private readonly style = document.head.createEl('style');

  constructor(core: Core) {
    this.core = core;
    const draw = () => this.draw();
    core.onMe(draw);
    core.onForget(draw);
  }

  private draw(): void {
    const { byYou, withYou } = sharedFolders(this.core.currentVault(), this.core.me?.shares_owned ?? []);
    const css = folderMarkRule(byYou, icon(SHARED_BY_YOU_ICON)) + folderMarkRule(withYou, icon(SHARED_WITH_YOU_ICON));
    if (this.style.textContent !== css) this.style.textContent = css;
  }

  remove(): void {
    this.style.remove();
  }
}

/** One of Obsidian's icons as an SVG document. */
function icon(id: string): string {
  const svg = getIcon(id);
  return svg ? new XMLSerializer().serializeToString(svg) : '';
}
