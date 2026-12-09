// Ignore lists (design doc: Ignored files): a device's, of vault paths it
// leaves out of sync, and a repo's, of repo paths the service never takes
// into the working copy from anyone. A pattern per line, in a subset of
// .gitignore's syntax:
//
//   # a comment, and blank lines, are skipped
//   *.tmp            no slash: a file or folder of that name at any depth
//   .obsidian/workspace.json
//                    a slash: a path from the root (a leading / is allowed)
//   Archive/         a trailing slash: that folder and everything in it
//   *  ?  **         any characters but /, one character but /, anything
//
// Letter case is ignored, as on macOS and Windows. Negation (!) is not supported.

export type IgnoreMatcher = (vaultPath: string) => boolean;

/** Patterns that are not valid, with the reason, for the settings tab. */
export function ignoreProblems(text: string): string[] {
  return patterns(text)
    .filter((p) => p.startsWith('!'))
    .map((p) => `${p}: negation (!) is not supported`);
}

function patterns(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== '' && !l.startsWith('#'));
}

function globToRegExp(glob: string): string {
  let out = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === '*') {
      if (glob[i + 1] === '*') {
        // "**/" matches zero or more folders; "**" elsewhere matches anything.
        if (glob[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 2;
        } else {
          out += '.*';
          i += 1;
        }
      } else {
        out += '[^/]*';
      }
    } else if (c === '?') {
      out += '[^/]';
    } else {
      out += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return out;
}

export function ignoreMatcher(text: string): IgnoreMatcher {
  const res: RegExp[] = [];
  for (const raw of patterns(text)) {
    if (raw.startsWith('!')) continue;
    const folder = raw.endsWith('/');
    let p = folder ? raw.slice(0, -1) : raw;
    if (p === '' || p === '/') continue;
    const anchored = p.includes('/');
    if (p.startsWith('/')) p = p.slice(1);
    const body = globToRegExp(p);
    // A match of a folder covers everything below it; a file pattern also matches a folder of that name.
    const prefix = anchored ? '^' : '^(?:.*/)?';
    const tail = folder ? '/' : '(?:/|$)';
    res.push(new RegExp(`${prefix}${body}${tail}`, 'i'));
  }
  if (res.length === 0) return () => false;
  return (vaultPath) => res.some((re) => re.test(vaultPath));
}

/** Every pattern matches a path inside it: the whole mount is ignored. */
const EVERYTHING = '**';

/**
 * A repo's ignore list as it applies inside a mount at `prefix` (a repo
 * folder ending in `/`, or '' for the whole repo), for matching mount paths.
 * A device then leaves out at least what the service refuses: where a
 * pattern can't be turned exactly, it ignores more, never less. Patterns
 * that match nothing inside the mount are left out, so a recipient never
 * sees the owner's other folders.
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
      // At any depth: also on a folder above the mount, which then ignores all of it.
      const matches = ignoreMatcher(p);
      out.push(ancestors.some((a) => matches(a)) ? EVERYTHING : raw);
      continue;
    }
    const segments = p.split('/');
    let i = 0;
    let translated: string | null = null;
    for (; i < folders.length; i++) {
      const seg = segments[i];
      if (seg === undefined) {
        translated = EVERYTHING; // the pattern names a folder above the mount, or the mount's own
        break;
      }
      if (seg.includes('**')) {
        // "**" may take up any part of the prefix: from here on, at any depth.
        const rest = segments.slice(i).join('/');
        translated = `${rest.startsWith('**') ? '' : '**/'}${rest}${folder ? '/' : ''}`;
        break;
      }
      if (!new RegExp(`^${globToRegExp(seg)}$`, 'i').test(folders[i]!)) break;
    }
    if (translated !== null) out.push(translated);
    else if (i === folders.length) {
      const rest = segments.slice(i).join('/');
      out.push(rest === '' ? EVERYTHING : `/${rest}${folder ? '/' : ''}`);
    }
  }
  return [...new Set(out)].join('\n');
}
