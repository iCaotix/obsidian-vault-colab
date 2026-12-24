import { extension, mergeCanvas, mergeClean } from '@vault-collab/shared';

// docs/design/sync.md, Conflict handling.

const TEXT_EXTENSIONS = new Set(['md', 'txt', 'canvas', 'base', 'csv', 'css', 'json']);
const JSON_EXTENSIONS = new Set(['canvas', 'json']);
const YAML_EXTENSIONS = new Set(['base']);

/** Throws if the text is not valid YAML. In the plugin, this is `parseYaml` of Obsidian. */
export type ParseYaml = (text: string) => unknown;

export function isTextPath(path: string): boolean {
  return TEXT_EXTENSIONS.has(extension(path)) || isGitignore(path);
}

export const isGitignore = (path: string): boolean => path === '.gitignore' || path.endsWith('/.gitignore');

const decoder = new TextDecoder('utf-8', { fatal: true });
const encoder = new TextEncoder();

function decode(bytes: Uint8Array): string | null {
  try {
    return decoder.decode(bytes);
  } catch {
    return null;
  }
}

/** In these files, a combination of lines from two versions can be incorrect. */
export function isStructured(path: string): boolean {
  const ext = extension(path);
  return JSON_EXTENSIONS.has(ext) || YAML_EXTENSIONS.has(ext);
}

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

/** Returns null when the edits overlap or the result is not valid. */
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
  // A canvas merges by card first, because two cards added at the end overlap line by line.
  if (ext === 'canvas') {
    const merged = mergeCanvas(b, l, r);
    if (merged !== null) return encoder.encode(merged);
  }
  const merged = mergeClean(b, l, r);
  if (merged === null || !parses(path, merged, parseYaml)) return null;
  return encoder.encode(merged);
}
