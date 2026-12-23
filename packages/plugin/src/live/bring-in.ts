import { mergeClean, textEdits } from '@vault-collab/shared';
import type * as Y from 'yjs';

// Offline edits (docs/design/live-editing.md). The text of a note on the device
// can be different from its live document. The changes after the last common
// base go into the document as edits of this device, line by line. Where the
// two sides changed the same lines, the sync makes a conflict copy.

/** `text` must contain `from`. */
function applyText(text: Y.Text, from: string, to: string): void {
  const edits = textEdits(from, to);
  if (edits.length === 0) return;
  text.doc!.transact(() => {
    for (const e of edits) {
      if (e.remove > 0) text.delete(e.index, e.remove);
      if (e.insert !== '') text.insert(e.index, e.insert);
    }
  });
}

/**
 * `base` is the last text that the two sides had in common. The document then
 * contains the returned text, and the caller must put the same text in the
 * editor. If the two sides changed the same lines, the result is null, and the
 * document does not change.
 */
export function bringIn(text: Y.Text, base: string, local: string): string | null {
  const live = text.toString();
  const merged = mergeClean(base, local, live);
  if (merged !== null) applyText(text, live, merged);
  return merged;
}
