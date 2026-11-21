import { diff3Merge } from 'node-diff3';

// Design doc: Conflict handling. Text files merge line by line; JSON- and
// YAML-shaped results must still parse, or the caller falls back to a conflict copy.

const TEXT_EXTENSIONS = new Set(['md', 'txt', 'canvas', 'base', 'csv', 'css', 'json']);
const JSON_EXTENSIONS = new Set(['canvas', 'json']);
/** Bases are YAML. */
const YAML_EXTENSIONS = new Set(['base']);

/** Throws on text that is not valid YAML; Obsidian's `parseYaml` in the plugin. */
export type ParseYaml = (text: string) => unknown;

function extension(path: string): string {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  return dot <= 0 ? '' : name.slice(dot + 1).toLowerCase();
}

export function isTextPath(path: string): boolean {
  return TEXT_EXTENSIONS.has(extension(path));
}

const decoder = new TextDecoder('utf-8', { fatal: true });
const encoder = new TextEncoder();

function decode(bytes: Uint8Array): string | null {
  try {
    return decoder.decode(bytes);
  } catch {
    return null;
  }
}

/** Split into lines, each keeping its line ending, so joining restores the bytes. */
function lines(text: string): string[] {
  return text === '' ? [] : text.split(/(?<=\n)/);
}

/**
 * Three-way merge of `local` and `remote` against `base`. Returns the merged
 * bytes, or null when the edits overlap or the result is not usable.
 */
export function mergeText(
  path: string,
  base: Uint8Array,
  local: Uint8Array,
  remote: Uint8Array,
  parseYaml: ParseYaml,
): Uint8Array | null {
  const [b, l, r] = [decode(base), decode(local), decode(remote)];
  if (b === null || l === null || r === null) return null;
  const regions = diff3Merge(lines(l), lines(b), lines(r), { excludeFalseConflicts: true });
  let merged = '';
  for (const region of regions) {
    if (region.conflict) return null;
    merged += region.ok.join('');
  }
  const ext = extension(path);
  const parse = JSON_EXTENSIONS.has(ext) ? JSON.parse : YAML_EXTENSIONS.has(ext) ? parseYaml : null;
  if (parse) {
    try {
      parse(merged);
    } catch {
      return null;
    }
  }
  return encoder.encode(merged);
}

/** "Notes/Plan.md" -> "Notes/Plan (conflict 2026-11-21 anna).md". */
export function conflictPath(path: string, username: string, date: Date, attempt = 0): string {
  const slash = path.lastIndexOf('/');
  const dir = path.slice(0, slash + 1);
  const name = path.slice(slash + 1);
  const dot = name.lastIndexOf('.');
  const [stem, ext] = dot <= 0 ? [name, ''] : [name.slice(0, dot), name.slice(dot)];
  const day = date.toISOString().slice(0, 10);
  const counter = attempt > 0 ? ` ${attempt + 1}` : '';
  return `${dir}${stem} (conflict ${day} ${username}${counter})${ext}`;
}
