import { mergeCanvas } from '@vault-colab/shared';
import { diff3Merge } from 'node-diff3';

// Design doc: Conflict handling. Text files merge line by line, canvases card
// by card first; JSON- and YAML-shaped results must still parse, or the caller
// falls back to a conflict copy.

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
  const ext = extension(path);
  // A canvas by card first: two cards added at the end overlap line by line.
  if (ext === 'canvas') {
    const merged = mergeCanvas(b, l, r);
    if (merged !== null) return encoder.encode(merged);
  }
  const regions = diff3Merge(lines(l), lines(b), lines(r), { excludeFalseConflicts: true });
  let merged = '';
  for (const region of regions) {
    if (region.conflict) return null;
    merged += region.ok.join('');
  }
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
