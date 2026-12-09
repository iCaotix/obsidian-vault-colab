import { describe, expect, it } from 'vitest';
import { mergeCanvas } from '../src/canvas.ts';

// Canvas merges by card: both people's cards and edits, in Obsidian's layout.

const card = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  type: 'text',
  text: id,
  x: 0,
  y: 0,
  width: 250,
  height: 60,
  ...extra,
});
/** As Obsidian writes a canvas: tabs, and each card on a line of its own. */
const canvas = (nodes: object[], edges: object[] = []) => {
  const list = (items: object[]) =>
    items.length === 0 ? '[]' : `[\n${items.map((i) => `\t\t${JSON.stringify(i)}`).join(',\n')}\n\t]`;
  return `{\n\t"nodes":${list(nodes)},\n\t"edges":${list(edges)}\n}`;
};

describe('mergeCanvas', () => {
  const base = canvas([card('a'), card('b')]);

  it('keeps cards both people added at the end, where a line merge gives up', () => {
    const local = canvas([card('a'), card('b'), card('mine')]);
    const remote = canvas([card('a'), card('b'), card('theirs')]);
    expect(mergeCanvas(base, local, remote)).toBe(canvas([card('a'), card('b'), card('theirs'), card('mine')]));
  });

  it('merges a card field by field: one moves it, the other edits its text', () => {
    const local = canvas([card('a', { x: 300 }), card('b')]);
    const remote = canvas([card('a', { text: 'new text' }), card('b')]);
    expect(mergeCanvas(base, local, remote)).toBe(canvas([card('a', { text: 'new text', x: 300 }), card('b')]));
  });

  it('gives up when both changed the same field of a card differently', () => {
    const local = canvas([card('a', { text: 'mine' }), card('b')]);
    const remote = canvas([card('a', { text: 'theirs' }), card('b')]);
    expect(mergeCanvas(base, local, remote)).toBeNull();
  });

  it('deletes a card one side deleted, unless the other changed it, and drops edges to a deleted card', () => {
    const withEdge = canvas([card('a'), card('b')], [{ id: 'e', fromNode: 'a', toNode: 'b' }]);
    const local = canvas([card('a')], [{ id: 'e', fromNode: 'a', toNode: 'b' }]);
    const remote = canvas(
      [card('a'), card('b')],
      [
        { id: 'e', fromNode: 'a', toNode: 'b' },
        { id: 'f', fromNode: 'b', toNode: 'a' },
      ],
    );
    expect(mergeCanvas(withEdge, local, remote)).toBe(canvas([card('a')], []));
    const edited = canvas([card('a'), card('b', { text: 'kept' })], [{ id: 'e', fromNode: 'a', toNode: 'b' }]);
    expect(mergeCanvas(withEdge, local, edited)).toBe(
      canvas([card('a'), card('b', { text: 'kept' })], [{ id: 'e', fromNode: 'a', toNode: 'b' }]),
    );
  });

  it('merges a new canvas both made, and keeps other JSON layouts and the final newline', () => {
    expect(mergeCanvas('', canvas([card('a')]), canvas([card('b')]))).toBe(canvas([card('b'), card('a')]));
    const pretty = (nodes: object[]) => `${JSON.stringify({ nodes, edges: [] }, null, 2)}\n`;
    expect(mergeCanvas(pretty([card('a')]), pretty([card('a'), card('l')]), pretty([card('a'), card('r')]))).toBe(
      pretty([card('a'), card('r'), card('l')]),
    );
  });

  it('gives up on what is not a canvas', () => {
    expect(mergeCanvas(base, '{"nodes": [', base)).toBeNull();
    expect(mergeCanvas(base, '[1, 2]', base)).toBeNull();
  });
});
