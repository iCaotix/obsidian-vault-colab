// Ignore lists (docs/design/sync.md, Rules for edge cases). The list of a
// device contains vault paths that the device does not sync. The list of a repo
// contains repo paths that the service does not accept into the working copy
// from any user. There is one pattern on each line, in a subset of the
// .gitignore syntax:
//
//   # a comment      ignored, as are blank lines
//   *.tmp            no slash: a file or folder of that name at any depth
//   .obsidian/workspace.json
//                    a slash: a path from the root (a / at the start is permitted)
//   Archive/         a slash at the end: that folder and all its contents
//   *  ?  **         any characters but /, one character but /, any characters
//
// Letter case has no effect, as on macOS and Windows. Negation (!) is not
// available.

export type IgnoreMatcher = (vaultPath: string) => boolean;

export function ignoreProblems(text: string): string[] {
  return patterns(text)
    .filter((p) => p.startsWith('!'))
    .map((p) => `${p}: negation (!) is not available`);
}

function patterns(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== '' && !l.startsWith('#'));
}

/**
 * The patterns of a .gitignore for an ignore list, and the lines that an ignore
 * list cannot have: exceptions (!), sets of characters ([a-z]) and escapes (\\).
 * The same applies to a pattern that ignores all files, for example `*`. It is
 * there together with exceptions, and without them nothing syncs.
 */
export function gitignorePatterns(text: string): { patterns: string[]; refused: string[] } {
  const lines = [...new Set(patterns(text))];
  const usable = (line: string) => !/^!|[[\\]/.test(line) && !/^[*/]+$/.test(line);
  return { patterns: lines.filter(usable), refused: lines.filter((line) => !usable(line)) };
}

type Step =
  | { kind: 'char'; char: string }
  /** `?`: one character but /. */
  | { kind: 'one' }
  /** `*`: any characters but /. */
  | { kind: 'segment' }
  /** `**`: any characters. */
  | { kind: 'any' }
  /** `**` and a slash: nothing, or any text that ends in a slash. */
  | { kind: 'folders' };

function steps(glob: string): Step[] {
  const out: Step[] = [];
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === '?') out.push({ kind: 'one' });
    else if (c !== '*') out.push({ kind: 'char', char: c.toLowerCase() });
    else if (glob[i + 1] !== '*') out.push({ kind: 'segment' });
    else if (glob[i + 2] === '/') {
      out.push({ kind: 'folders' });
      i += 2;
    } else {
      out.push({ kind: 'any' });
      i += 1;
    }
  }
  return out;
}

/**
 * True if a glob matches a path from its start to a position where `ends` is
 * true. It follows all the possible matches at the same time. Thus the time
 * increases only with the lengths of the glob and the path. A regular expression
 * with some wildcards can keep the service busy for minutes.
 */
function matches(glob: readonly Step[], path: string, ends: (next: string | undefined) => boolean): boolean {
  // The possible positions of a match: before step i, or inside the folders of step i.
  let at = new Set<number>();
  let inside = new Set<number>();
  const enter = (set: Set<number>, from: number) => {
    for (let i = from; !set.has(i); i++) {
      set.add(i);
      const kind = glob[i]?.kind;
      if (kind !== 'segment' && kind !== 'any' && kind !== 'folders') return;
    }
  };
  enter(at, 0);
  for (let n = 0; ; n++) {
    const c = path[n];
    if (at.has(glob.length) && ends(c)) return true;
    if (c === undefined || (at.size === 0 && inside.size === 0)) return false;
    const lower = c.toLowerCase();
    const next = new Set<number>();
    const nextInside = new Set<number>();
    for (const i of at) {
      const step = glob[i];
      if (step === undefined) continue;
      if (step.kind === 'char') {
        if (step.char === lower) enter(next, i + 1);
      } else if (step.kind === 'one') {
        if (c !== '/') enter(next, i + 1);
      } else if (step.kind === 'segment') {
        if (c !== '/') enter(next, i);
      } else if (step.kind === 'any') enter(next, i);
      else {
        nextInside.add(i);
        if (c === '/') enter(next, i + 1);
      }
    }
    for (const i of inside) {
      nextInside.add(i);
      if (c === '/') enter(next, i + 1);
    }
    at = next;
    inside = nextInside;
  }
}

/**
 * A regular expression for a pattern with a maximum of one `*` and no `**`. Null
 * for all other patterns. Most patterns are of this type. A regular expression
 * is much faster, and with one wildcard it cannot become slow.
 */
function simplePattern(glob: string, anchored: boolean, folder: boolean): RegExp | null {
  if (glob.split('*').length > 2) return null;
  const body = glob
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace('*', '[^/]*')
    .replaceAll('?', '[^/]');
  return new RegExp(`${anchored ? '^' : '^(?:.*/)?'}${body}${folder ? '/' : '(?:/|$)'}`, 'is');
}

const matchesName = (glob: string, name: string): boolean => matches(steps(glob), name, (c) => c === undefined);

export function ignoreMatcher(text: string): IgnoreMatcher {
  const matchers: IgnoreMatcher[] = [];
  for (const raw of patterns(text)) {
    if (raw.startsWith('!')) continue;
    const folder = raw.endsWith('/');
    let p = folder ? raw.slice(0, -1) : raw;
    if (p === '' || p === '/') continue;
    const anchored = p.includes('/');
    if (p.startsWith('/')) p = p.slice(1);
    const simple = simplePattern(p, anchored, folder);
    if (simple) {
      matchers.push((path) => simple.test(path));
      continue;
    }
    const glob: Step[] = anchored ? steps(p) : [{ kind: 'folders' }, ...steps(p)];
    // A match of a folder includes all its contents. A file pattern also matches a folder of that name.
    const ends = (next: string | undefined) => next === '/' || (!folder && next === undefined);
    matchers.push((path) => matches(glob, path, ends));
  }
  if (matchers.length === 0) return () => false;
  return (vaultPath) => matchers.some((m) => m(vaultPath));
}

/** This pattern matches all the paths: the mount is fully ignored. */
const EVERYTHING = '**';

/**
 * The part of a repo's ignore list that applies inside a mount at `prefix`, for
 * matches with mount paths. `prefix` is a repo folder with `/` at the end, or
 * '' for the full repo. A device then ignores all the paths that the service
 * rejects. If an exact conversion of a pattern is not possible, the device
 * ignores more paths, not fewer. The result does not include patterns that
 * match nothing inside the mount. Thus a recipient does not see the names of
 * the owner's other folders.
 */
export function mountIgnore(text: string, prefix: string): string {
  if (prefix === '')
    return patterns(text)
      .filter((p) => !p.startsWith('!'))
      .join('\n');
  const folders = prefix.replace(/\/$/, '').split('/');
  const ancestors = folders.map((_, i) => folders.slice(0, i + 1).join('/'));
  const out: string[] = [];
  for (const raw of patterns(text)) {
    if (raw.startsWith('!')) continue;
    const folder = raw.endsWith('/');
    let p = folder ? raw.slice(0, -1) : raw;
    if (p.startsWith('/')) p = p.slice(1);
    if (p === '') continue;
    if (!p.includes('/')) {
      // At any depth: the pattern can also match a folder above the mount. Then it ignores the full mount.
      const ignored = ignoreMatcher(p);
      out.push(ancestors.some((a) => ignored(a)) ? EVERYTHING : raw);
      continue;
    }
    const segments = p.split('/');
    let i = 0;
    let translated: string | null = null;
    for (; i < folders.length; i++) {
      const seg = segments[i];
      if (seg === undefined) {
        translated = EVERYTHING; // the pattern names a folder above the mount, or the folder of the mount
        break;
      }
      if (seg.includes('**')) {
        // "**" can match any part of the prefix. From this position, the pattern applies at any depth.
        const rest = segments.slice(i).join('/');
        translated = `${rest.startsWith('**') ? '' : '**/'}${rest}${folder ? '/' : ''}`;
        break;
      }
      if (!matchesName(seg, folders[i]!)) break;
    }
    if (translated !== null) out.push(translated);
    else if (i === folders.length) {
      const rest = segments.slice(i).join('/');
      out.push(rest === '' ? EVERYTHING : `/${rest}${folder ? '/' : ''}`);
    }
  }
  return [...new Set(out)].join('\n');
}
