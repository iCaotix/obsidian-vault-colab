// @ts-check

// The icons the page draws, as Obsidian draws them.

const SVG = 'http://www.w3.org/2000/svg';

/** One shape: its kind (6 path, 1 circle, 0 line, 5 rect), then its values. */
/** @typedef {[number, ...(string | number)[]]} Shape */

/**
 * Lucide icons (ISC license, lucide.dev), as Obsidian bundles them: a list of
 * shapes, 6 a path, 1 a circle (filled when a fifth value is set), 0 a line,
 * 5 a rect.
 */
/** @type {Record<string, Shape[]>} */
const ICONS = {
  gauge: [
    [6, 'm12 14 4-4'],
    [6, 'M3.34 19a10 10 0 1 1 17.32 0'],
  ],
  history: [
    [6, 'M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8'],
    [6, 'M3 3v5h5'],
    [6, 'M12 7v5l4 2'],
  ],
  users: [
    [6, 'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2'],
    [6, 'M16 3.128a4 4 0 0 1 0 7.744'],
    [6, 'M22 21v-2a4 4 0 0 0-3-3.87'],
    [1, 9, 7, 4],
  ],
  'user-plus': [
    [6, 'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2'],
    [1, 9, 7, 4],
    [0, 19, 8, 19, 14],
    [0, 22, 11, 16, 11],
  ],
  'monitor-smartphone': [
    [6, 'M18 8V6a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h8'],
    [6, 'M10 19v-3.96 3.15'],
    [6, 'M7 19h5'],
    [5, 16, 12, 6, 10, 2],
  ],
  vault: [
    [5, 3, 3, 18, 18, 2],
    [1, 7.5, 7.5, 0.5, 1],
    [6, 'm7.9 7.9 2.7 2.7'],
    [1, 16.5, 7.5, 0.5, 1],
    [6, 'm13.4 10.6 2.7-2.7'],
    [1, 7.5, 16.5, 0.5, 1],
    [6, 'm7.9 16.1 2.7-2.7'],
    [1, 16.5, 16.5, 0.5, 1],
    [6, 'm13.4 13.4 2.7 2.7'],
    [1, 12, 12, 2],
  ],
  'git-branch': [
    [6, 'M15 6a9 9 0 0 0-9 9V3'],
    [1, 18, 6, 3],
    [1, 6, 18, 3],
  ],
  'folder-symlink': [
    [
      6,
      'M2 9.35V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H20a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2h7',
    ],
    [6, 'm8 16 3-3-3-3'],
  ],
  network: [
    [5, 16, 16, 6, 6, 1],
    [5, 2, 16, 6, 6, 1],
    [5, 9, 2, 6, 6, 1],
    [6, 'M5 16v-3a1 1 0 0 1 1-1h12a1 1 0 0 1 1 1v3'],
    [6, 'M12 12V8'],
  ],
  'key-round': [
    [
      6,
      'M2.586 17.414A2 2 0 0 0 2 18.828V21a1 1 0 0 0 1 1h3a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h1a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h.172a2 2 0 0 0 1.414-.586l.814-.814a6.5 6.5 0 1 0-4-4z',
    ],
    [1, 16.5, 7.5, 0.5, 1],
  ],
  'log-out': [
    [6, 'm16 17 5-5-5-5'],
    [6, 'M21 12H9'],
    [6, 'M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4'],
  ],
  search: [
    [6, 'm21 21-4.34-4.34'],
    [1, 11, 11, 8],
  ],
  'chevrons-up-down': [
    [6, 'm7 15 5 5 5-5'],
    [6, 'm7 9 5-5 5 5'],
  ],
};

/**
 * An icon as Obsidian draws it: 24 units, stroked in the current colour.
 * @param {string} name
 */
export function icon(name) {
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', `svg-icon lucide-${name}`);
  svg.setAttribute('aria-hidden', 'true');
  for (const [kind, ...v] of ICONS[name] ?? []) {
    /** @type {[string, Record<string, string | number | undefined>]} */
    const [tag, attrs] =
      kind === 6
        ? ['path', { d: v[0] }]
        : kind === 1
          ? ['circle', { cx: v[0], cy: v[1], r: v[2], ...(v[3] ? { fill: 'currentColor' } : {}) }]
          : kind === 0
            ? ['line', { x1: v[0], y1: v[1], x2: v[2], y2: v[3] }]
            : ['rect', { x: v[0], y: v[1], width: v[2], height: v[3], rx: v[4] ?? 0, ry: v[5] ?? v[4] ?? 0 }];
    const shape = document.createElementNS(SVG, tag);
    for (const [k, value] of Object.entries(attrs)) shape.setAttribute(k, String(value));
    svg.append(shape);
  }
  return svg;
}
