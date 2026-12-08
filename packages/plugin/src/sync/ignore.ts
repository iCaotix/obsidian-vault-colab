// The ignore list in the plugin's settings (design doc: Ignored files): vault
// paths this device leaves out of sync in both directions. A pattern per line,
// in a subset of .gitignore's syntax:
//
//   # a comment, and blank lines, are skipped
//   *.tmp            no slash: a file or folder of that name at any depth
//   .obsidian/workspace.json
//                    a slash: a path from the vault's root (a leading / is allowed)
//   Archive/         a trailing slash: that folder and everything in it
//   *  ?  **         any characters but /, one character but /, anything
//
// Letter case is ignored, as on macOS and Windows. Negation (!) is not supported.

export type IgnoreMatcher = (vaultPath: string) => boolean;

/** The default list: the per-device workspace files, which change with every click. */
export function defaultIgnore(configDir: string): string {
  return [`${configDir}/workspace.json`, `${configDir}/workspace-mobile.json`].join('\n');
}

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
