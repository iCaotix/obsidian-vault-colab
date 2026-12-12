import { extension, mergeCanvas, mergeClean } from '@vault-colab/shared';

// Design doc: Conflict handling. Text files merge line by line, canvases card
// by card first; JSON- and YAML-shaped results must still parse, or the caller
// falls back to a conflict copy.

const TEXT_EXTENSIONS = new Set(['md', 'txt', 'canvas', 'base', 'csv', 'css', 'json']);
const JSON_EXTENSIONS = new Set(['canvas', 'json']);
/** Bases are YAML. */
const YAML_EXTENSIONS = new Set(['base']);

/** Throws on text that is not valid YAML; Obsidian's `parseYaml` in the plugin. */
export type ParseYaml = (text: string) => unknown;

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

/** Canvases, other JSON and Bases: lines put together from two versions may not parse any more. */
export function isStructured(path: string): boolean {
  const ext = extension(path);
  return JSON_EXTENSIONS.has(ext) || YAML_EXTENSIONS.has(ext);
}

/** Whether a text is usable as the file at `path`: JSON and YAML have to parse, anything else always is. */
export function parses(path: string, text: string, parseYaml: ParseYaml): boolean {
  const ext = extension(path);
  const parse = JSON_EXTENSIONS.has(ext) ? JSON.parse : YAML_EXTENSIONS.has(ext) ? parseYaml : null;
  try {
    parse?.(text);
    return true;
  } catch {
    return false;
  }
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
  const ext = extension(path);
  // A canvas by card first: two cards added at the end overlap line by line.
  if (ext === 'canvas') {
    const merged = mergeCanvas(b, l, r);
    if (merged !== null) return encoder.encode(merged);
  }
  const merged = mergeClean(b, l, r);
  if (merged === null || !parses(path, merged, parseYaml)) return null;
  return encoder.encode(merged);
}
