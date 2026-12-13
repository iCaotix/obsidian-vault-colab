// Marks for shared folders in the file explorer of Obsidian (design doc:
// Sharing a folder). Obsidian has no API for the rows of the explorer, and
// draws them only while they are in view. Thus the marks are style rules that
// match a row by its path. The rules also apply to rows that Obsidian draws
// later.

/** A path inside a quoted CSS string. */
const quoted = (text: string) =>
  `"${text.replace(/["\\\n\r\f]/g, (c) => (c === '"' || c === '\\' ? `\\${c}` : `\\${c.charCodeAt(0).toString(16)} `))}"`;

/** A rule that draws `icon`, an SVG document, at the end of the rows of these folders, in the color of the row. */
export function folderMarkRule(paths: readonly string[], icon: string): string {
  if (paths.length === 0) return '';
  const rows = paths.map((path) => `.nav-folder-title[data-path=${quoted(path)}]::after`).join(',\n');
  const image = `url("data:image/svg+xml,${encodeURIComponent(icon)}") center / contain no-repeat`;
  return `${rows} {
  content: '';
  flex: none;
  align-self: center;
  width: var(--icon-xs);
  height: var(--icon-xs);
  margin-inline-start: auto;
  background-color: var(--text-faint);
  -webkit-mask: ${image};
  mask: ${image};
}
`;
}
