// Marks for shared folders in Obsidian's file explorer (design doc: Sharing
// a folder). Obsidian has no API for its rows, and draws them only while they
// are in view, so the marks are style rules that match a row by its path:
// they hold for rows drawn later, and nothing has to be put back.

/** A path inside a quoted CSS string. */
const quoted = (text: string) =>
  `"${text.replace(/["\\\n\r\f]/g, (c) => (c === '"' || c === '\\' ? `\\${c}` : `\\${c.charCodeAt(0).toString(16)} `))}"`;

/** A rule that draws `icon`, an SVG document, at the end of these folders' rows, in the row's own colour. */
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
