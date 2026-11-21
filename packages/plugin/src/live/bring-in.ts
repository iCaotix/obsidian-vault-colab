import { rebaseText, textEdits } from '@vault-colab/shared';
import type * as Y from 'yjs';

// Design doc: Live co-editing, offline edits. A note's text on the device
// can differ from its live document: edited while offline, or while the
// connection was down. Its changes since a common base go into the document
// as edits of this device's own, line by line; neither side is ever replaced
// wholesale, and where both changed the same lines both versions stay.

/** Apply the splices that turn `from` into `to` to a Y.Text that holds `from`. */
export function applyText(text: Y.Text, from: string, to: string, origin?: unknown): void {
  const edits = textEdits(from, to);
  if (edits.length === 0) return;
  text.doc!.transact(() => {
    for (const e of edits) {
      if (e.remove > 0) text.delete(e.index, e.remove);
      if (e.insert !== '') text.insert(e.index, e.insert);
    }
  }, origin);
}

/**
 * Merge the device's text into the live document against `base`, the last
 * text both had in common. Answers the merged text, which the document holds
 * afterwards and the editor must be brought to.
 */
export function bringIn(text: Y.Text, base: string, local: string): string {
  const live = text.toString();
  const merged = rebaseText(base, local, live);
  applyText(text, live, merged);
  return merged;
}
