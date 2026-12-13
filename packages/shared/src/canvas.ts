// Canvas merges by card (TODO: Features). A canvas is JSON with a `nodes` array
// and an `edges` array. Each item has an `id`, and Obsidian writes one item on
// each line. When two people add a card, the two changes include the line
// before it, because of the comma at its end. A line merge then stops.
//
// This code merges the arrays by id, and each card field by field. Thus it
// keeps the cards and the edits of the two people. It stops only where the two
// people changed the same field of the same card to different values. As in all
// the other merges, an edit has priority over a deletion.

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Item = { [key: string]: Json };

const same = (a: Json | undefined, b: Json | undefined) => JSON.stringify(a) === JSON.stringify(b);

/** The merge throws this when the two sides changed one thing to different values. */
class Clash extends Error {}

/** Three-way merge of one value: the side that changed it, or the two sides if they are the same. */
function pick(base: Json | undefined, local: Json | undefined, remote: Json | undefined): Json | undefined {
  if (same(local, remote)) return local;
  if (same(local, base)) return remote;
  if (same(remote, base)) return local;
  throw new Clash();
}

/**
 * Three-way merge of two objects, key by key. The keys have the sequence of the
 * remote object. The new local keys come after them.
 */
function mergeObject(base: Item, local: Item, remote: Item): Item {
  const out: Item = {};
  for (const key of new Set([...Object.keys(remote), ...Object.keys(local), ...Object.keys(base)])) {
    const value = pick(base[key], local[key], remote[key]);
    if (value !== undefined) out[key] = value;
  }
  return out;
}

const isItems = (v: Json | undefined): v is Item[] =>
  Array.isArray(v) &&
  v.every((x) => typeof x === 'object' && x !== null && !Array.isArray(x) && typeof x.id === 'string');

/**
 * Three-way merge of an array of items by id. The items have the sequence of
 * the remote array. The new local items come after them.
 */
function mergeItems(base: Item[], local: Item[], remote: Item[]): Item[] {
  const byId = (items: Item[]) => new Map(items.map((i) => [i.id as string, i]));
  const [b, l, r] = [byId(base), byId(local), byId(remote)];
  const out: Item[] = [];
  const order = [...r.keys(), ...[...l.keys()].filter((id) => !r.has(id))];
  for (const id of new Set([...order, ...b.keys()])) {
    const [bi, li, ri] = [b.get(id), l.get(id), r.get(id)];
    if (li && ri) out.push(bi ? mergeObject(bi, li, ri) : same(li, ri) ? li : mergeObject({}, li, ri));
    else if (li && !ri) {
      // Deleted on the remote side: remove it, but keep it if it changed here.
      if (!bi || !same(li, bi)) out.push(li);
    } else if (ri && !li) {
      if (!bi || !same(ri, bi)) out.push(ri);
    }
  }
  // Keep the sequence: the remote items, then the new local items.
  const rank = new Map(order.map((id, i) => [id, i]));
  return out.sort((x, y) => (rank.get(x.id as string) ?? 0) - (rank.get(y.id as string) ?? 0));
}

function parse(text: string): Item | null {
  if (text.trim() === '') return {};
  try {
    const v = JSON.parse(text) as Json;
    return typeof v === 'object' && v !== null && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

/** The layout of Obsidian: tabs, and one line for each item of an array of objects. */
function obsidianLayout(canvas: Item): string {
  const entries = Object.entries(canvas).map(([key, value]) => {
    if (Array.isArray(value) && value.length > 0 && value.every((x) => typeof x === 'object' && x !== null)) {
      return `\t${JSON.stringify(key)}:[\n${value.map((x) => `\t\t${JSON.stringify(x)}`).join(',\n')}\n\t]`;
    }
    return `\t${JSON.stringify(key)}:${JSON.stringify(value)}`;
  });
  return `{\n${entries.join(',\n')}\n}`;
}

/** The merged canvas in the layout of `like`: the layout of Obsidian, one line, or JSON with its indent. */
function write(canvas: Item, like: string): string {
  const end = like.endsWith('\n') ? '\n' : '';
  const body = like.trim();
  if (body === '' || /^\t"[^"]+":\[$/m.test(like)) return obsidianLayout(canvas) + end;
  if (!body.includes('\n')) return JSON.stringify(canvas) + end;
  const indent = /^([ \t]+)"/m.exec(like)?.[1] ?? '\t';
  return JSON.stringify(canvas, null, indent) + end;
}

/**
 * Three-way merge of a canvas file: `nodes` and `edges` by id, and cards field
 * by field. Other keys merge as one value. The result is null if one of the
 * texts is not a canvas, or if the two sides changed the same thing to
 * different values. The caller then keeps the two versions. The merge removes
 * edges to cards that do not exist.
 */
export function mergeCanvas(base: string, local: string, remote: string): string | null {
  const [b, l, r] = [parse(base), parse(local), parse(remote)];
  if (!b || !l || !r) return null;
  try {
    const out: Item = {};
    for (const key of new Set([...Object.keys(r), ...Object.keys(l), ...Object.keys(b)])) {
      if ((key === 'nodes' || key === 'edges') && [b, l, r].every((c) => c[key] === undefined || isItems(c[key]))) {
        const items = (c: Item) => (c[key] as Item[] | undefined) ?? [];
        out[key] = mergeItems(items(b), items(l), items(r));
      } else {
        const value = pick(b[key], l[key], r[key]);
        if (value !== undefined) out[key] = value;
      }
    }
    if (Array.isArray(out.nodes) && Array.isArray(out.edges)) {
      const ids = new Set((out.nodes as Item[]).map((n) => n.id));
      out.edges = (out.edges as Item[]).filter(
        (e) => (e.fromNode === undefined || ids.has(e.fromNode)) && (e.toNode === undefined || ids.has(e.toNode)),
      );
    }
    return write(out, local);
  } catch (e) {
    if (e instanceof Clash) return null;
    throw e;
  }
}
