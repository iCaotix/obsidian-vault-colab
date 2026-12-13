import { rebaseText, textEdits } from '@vault-colab/shared';
import type * as Y from 'yjs';

// Design doc: Live co-editing, offline edits. The text of a note on the device
// can be different from its live document, because the user edited it offline
// or without a connection. The changes after the last common base go into the
// document as edits of this device, line by line. This code does not replace
// one full side with the other. Where the two sides changed the same lines, the
// two versions stay.

/** Apply the splices that change `from` into `to` to a Y.Text that contains `from`. */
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
 * Merge the text of the device into the live document against `base`, the last
 * text that the two sides had in common. Returns the merged text. The document
 * then contains this text, and the caller must put the same text in the editor.
 */
export function bringIn(text: Y.Text, base: string, local: string): string {
  const live = text.toString();
  const merged = rebaseText(base, local, live);
  applyText(text, live, merged);
  return merged;
}
