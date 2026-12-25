// The base CSS of a web page (docs/design/web-pages.md, The look). A page does
// not contain the CSS of Obsidian. This CSS gives the reading view its form
// with the CSS variables of Obsidian, whose values the device writes into the
// page. The rules of the theme, the snippets and the plugins come after it.
// Thus they change it as they change the reading view in Obsidian.

/** Icons of our own, as masks in the color of the text. */
const svg = (viewBox: string, path: string) =>
  `url("data:image/svg+xml,${encodeURIComponent(
    `<svg xmlns='http://www.w3.org/2000/svg' viewBox='${viewBox}'><path d='${path}' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'/></svg>`,
  )}")`;
const CHECK_MARK = svg('0 0 14 14', 'M3 7.5l2.5 2.5L11 4.5');
const CHEVRON = svg('0 0 24 24', 'M9 5l7 7-7 7');
const EXTERNAL = svg('0 0 24 24', 'M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5');

export const BASE_CSS = `
html, body { height: 100%; margin: 0; }
body { background-color: var(--background-primary); color: var(--text-normal); font-family: var(--font-interface); -webkit-text-size-adjust: 100%; }
.app-container, .horizontal-main-container, .workspace-leaf, .workspace-leaf-content, .view-content, .markdown-reading-view { height: 100%; }
.workspace { display: flex; height: 100%; }
.workspace-split.mod-root { flex: 1; min-width: 0; min-height: 0; }
.workspace-leaf-content, .view-content { display: flex; flex-direction: column; }
.markdown-reading-view { flex: 1; min-height: 0; }

.snapshot-nav { width: 260px; flex: none; overflow-y: auto; box-sizing: border-box; padding: var(--size-4-2); background-color: var(--background-secondary); border-inline-end: 1px solid var(--divider-color); }
.snapshot-nav .tree-item-self { display: flex; align-items: flex-start; padding: var(--size-2-2) var(--size-4-2); border-radius: var(--radius-s); color: var(--nav-item-color); font-size: var(--nav-item-size); line-height: var(--line-height-tight); cursor: pointer; }
.snapshot-nav .tree-item-self:hover { background-color: var(--nav-item-background-hover); color: var(--nav-item-color-hover); }
.snapshot-nav .tree-item-inner { flex: 1; min-width: 0; overflow-wrap: anywhere; }
.snapshot-nav .nav-folder-title { list-style: none; padding-inline-start: 0; user-select: none; -webkit-user-select: none; }
.snapshot-nav .nav-folder-title::-webkit-details-marker { display: none; }
.snapshot-nav .nav-file-title { padding-inline-start: 18px; }
.snapshot-nav .collapse-icon { flex: none; width: 18px; height: calc(1em * var(--line-height-tight)); background-color: var(--nav-collapse-icon-color, currentColor); -webkit-mask: ${CHEVRON} center / 10px no-repeat; mask: ${CHEVRON} center / 10px no-repeat; }
.snapshot-nav .nav-folder[open] > .nav-folder-title > .collapse-icon { transform: rotate(90deg); }
.snapshot-nav .nav-folder-children { margin-inline-start: 9px; padding-inline-start: 5px; border-inline-start: var(--nav-indentation-guide-width, 1px) solid var(--nav-indentation-guide-color, var(--divider-color)); }
@media (max-width: 700px) {
  .workspace { flex-direction: column; }
  .snapshot-nav { width: auto; max-height: 30vh; border-inline-end: 0; border-bottom: 1px solid var(--divider-color); }
}

.markdown-preview-view { box-sizing: border-box; height: 100%; overflow-y: auto; overflow-wrap: break-word; padding: var(--file-margins); font-family: var(--font-text); font-size: var(--font-text-size); line-height: var(--line-height-normal); color: var(--text-normal); background-color: var(--background-primary); tab-size: var(--indent-size); }
.markdown-preview-view.is-readable-line-width .markdown-preview-sizer { max-width: var(--file-line-width); margin-inline: auto; }
.markdown-preview-sizer { padding-bottom: var(--size-4-8); }
.inline-title { color: var(--inline-title-color); font-family: var(--inline-title-font); font-size: var(--inline-title-size); font-weight: var(--inline-title-weight); line-height: var(--inline-title-line-height); font-style: var(--inline-title-style); font-variant: var(--inline-title-variant); margin-block-end: var(--inline-title-margin-bottom, 0.5em); white-space: pre-wrap; }
.collapse-indicator, .heading-collapse-indicator, .list-collapse-indicator, .markdown-embed-link, .file-embed-link, .copy-code-button, pre.frontmatter, .markdown-preview-sizer > .mod-frontmatter { display: none !important; }

.markdown-rendered p, .markdown-rendered ul, .markdown-rendered ol, .markdown-rendered table, .markdown-rendered pre, .markdown-rendered blockquote { margin-block: var(--p-spacing); }
${[1, 2, 3, 4, 5, 6]
  .map(
    (n) =>
      `.markdown-rendered h${n} { margin-block: var(--p-spacing); font-family: var(--h${n}-font); font-size: var(--h${n}-size); font-weight: var(--h${n}-weight); line-height: var(--h${n}-line-height); color: var(--h${n}-color); font-style: var(--h${n}-style); font-variant: var(--h${n}-variant); letter-spacing: var(--h${n}-letter-spacing); }`,
  )
  .join('\n')}
.markdown-rendered strong { font-weight: var(--bold-weight); color: var(--bold-color); }
.markdown-rendered em { font-style: italic; color: var(--italic-color); }
.markdown-rendered del { text-decoration: line-through; }
.markdown-rendered mark { background-color: var(--highlight-background); color: var(--text-normal); }
${['red', 'orange', 'yellow', 'green', 'blue', 'purple']
  .map(
    (c) =>
      `.markdown-rendered mark[data-highlight="${c}"] { --highlight-background: var(--highlight-background-${c}); }`,
  )
  .join('\n')}
.markdown-rendered hr { border: none; border-top: var(--hr-thickness) solid var(--hr-color); margin-block: 2em; }
.markdown-rendered img { max-width: 100%; }
.internal-embed img { border-radius: var(--image-radius); }
.mermaid { text-align: center; }
.mermaid svg { max-width: 100%; height: auto; }

.markdown-rendered a, .markdown-rendered label.internal-link { cursor: pointer; }
.internal-link { color: var(--link-color); text-decoration-line: var(--link-decoration); }
.internal-link.snapshot-outside, .internal-link.is-unresolved { color: var(--link-unresolved-color); opacity: var(--link-unresolved-opacity); text-decoration-style: var(--link-unresolved-decoration-style); text-decoration-color: var(--link-unresolved-decoration-color); cursor: default; }
.external-link { color: var(--link-external-color); text-decoration-line: var(--link-external-decoration); }
.external-link::after { content: ""; display: inline-block; width: 0.75em; height: 0.75em; margin-inline-start: 0.15em; background-color: currentColor; opacity: 0.7; -webkit-mask: ${EXTERNAL} center / contain no-repeat; mask: ${EXTERNAL} center / contain no-repeat; }
.footnote-link, .footnote-backref { text-decoration: none; color: var(--link-color); }
.footnotes { font-size: var(--footnote-size); }
.tag { display: inline-block; background-color: var(--tag-background); border: var(--tag-border-width) solid var(--tag-border-color); border-radius: var(--tag-radius); color: var(--tag-color); font-size: var(--tag-size); font-weight: var(--tag-weight); text-decoration: var(--tag-decoration); padding: var(--tag-padding-y) var(--tag-padding-x); line-height: 1; }

.markdown-rendered ul, .markdown-rendered ol { padding-inline-start: var(--list-indent); }
.markdown-rendered li { margin-block: var(--list-spacing); }
.markdown-rendered li > ul, .markdown-rendered li > ol { margin-block: 0; }
.markdown-rendered li::marker { color: var(--list-marker-color); }
.markdown-rendered.show-indentation-guide li > ul, .markdown-rendered.show-indentation-guide li > ol { border-inline-start: var(--indentation-guide-width) solid var(--indentation-guide-color); }
.markdown-rendered li.task-list-item { list-style: none; }
.markdown-rendered .task-list-item-checkbox { appearance: none; -webkit-appearance: none; position: relative; box-sizing: border-box; width: var(--checkbox-size); height: var(--checkbox-size); margin-block: 0; margin-inline: calc(var(--checkbox-size) * -1.4) var(--size-4-2); vertical-align: middle; border: 1px solid var(--checkbox-border-color); border-radius: var(--checkbox-radius); background-color: transparent; }
.markdown-rendered .task-list-item-checkbox:checked { background-color: var(--checkbox-color); border-color: var(--checkbox-color); }
.markdown-rendered .task-list-item-checkbox:checked::after { content: ""; position: absolute; inset: 0; background-color: var(--checkbox-marker-color); -webkit-mask: ${CHECK_MARK} center / 80% no-repeat; mask: ${CHECK_MARK} center / 80% no-repeat; }
.markdown-rendered li.is-checked { color: var(--checklist-done-color); text-decoration: var(--checklist-done-decoration); }

.markdown-rendered blockquote { color: var(--blockquote-color); font-style: var(--blockquote-font-style); background-color: var(--blockquote-background-color); border-inline-start: var(--blockquote-border-thickness) solid var(--blockquote-border-color); margin-inline: 0; padding-block: 0; padding-inline: var(--size-4-6) 0; }

.markdown-rendered code { color: var(--code-normal); font-family: var(--font-monospace); font-size: var(--code-size); background-color: var(--code-background); border-radius: var(--code-radius); padding: 0.15em 0.3em; }
.markdown-rendered pre { overflow-x: auto; padding: var(--size-4-3) var(--size-4-4); background-color: var(--code-background); border-radius: var(--code-radius); white-space: var(--code-white-space); }
.markdown-rendered pre code { padding: 0; background: none; }
.token.comment, .token.prolog, .token.doctype, .token.cdata { color: var(--code-comment); }
.token.punctuation { color: var(--code-punctuation); }
.token.property, .token.tag, .token.constant, .token.symbol, .token.deleted { color: var(--code-tag); }
.token.boolean, .token.number { color: var(--code-value); }
.token.selector, .token.attr-name, .token.string, .token.char, .token.builtin, .token.inserted { color: var(--code-string); }
.token.operator, .token.entity, .token.url { color: var(--code-operator); }
.token.atrule, .token.attr-value, .token.keyword { color: var(--code-keyword); }
.token.function, .token.class-name { color: var(--code-function); }
.token.regex, .token.important, .token.variable { color: var(--code-important); }

.markdown-rendered table { border-collapse: collapse; }
.markdown-rendered th, .markdown-rendered td { border: var(--table-border-width) solid var(--table-border-color); padding: var(--size-2-2) var(--size-4-2); }
.markdown-rendered th { color: var(--table-header-color); font-weight: var(--table-header-weight); font-size: var(--table-header-size); background-color: var(--table-header-background); }
.markdown-rendered td { color: var(--table-text-color); font-size: var(--table-text-size); }

.callout { --callout-color: var(--callout-default); overflow: hidden; margin: 1em 0; padding: var(--callout-padding); border-style: solid; border-width: var(--callout-border-width); border-radius: var(--callout-radius); border-color: color-mix(in oklch, var(--callout-color) calc(var(--callout-border-opacity) * 100%), transparent); background-color: color-mix(in oklch, var(--callout-color) 10%, transparent); mix-blend-mode: var(--callout-blend-mode); }
.callout-title { display: flex; gap: var(--size-4-1); align-items: flex-start; padding: var(--callout-title-padding); color: var(--callout-color); font-size: var(--callout-title-size); line-height: var(--line-height-tight); }
.callout-title-inner { font-weight: var(--callout-title-weight); color: var(--callout-title-color); }
.callout-icon { display: flex; align-items: center; flex: none; }
.callout-content { padding: var(--callout-content-padding); background-color: var(--callout-content-background); overflow-x: auto; }

.svg-icon { width: var(--icon-size, 18px); height: var(--icon-size, 18px); stroke-width: var(--icon-stroke, 1.75px); flex: none; }
.internal-embed:not(.image-embed) { display: block; }
.markdown-embed { margin: var(--p-spacing) 0; padding: var(--embed-padding); background-color: var(--embed-background); border-inline-start: var(--embed-border-start, var(--embed-border-left)); border-top: var(--embed-border-top); border-bottom: var(--embed-border-bottom); font-style: var(--embed-font-style); }
.markdown-embed .markdown-preview-view { padding: 0; height: auto; overflow: visible; }
.markdown-embed .markdown-preview-sizer { padding-bottom: 0; }
.markdown-embed-title { display: none; }

.metadata-container { margin-block: var(--size-4-2) var(--size-4-6); }
.metadata-properties-title { font-size: var(--metadata-title-size, var(--font-text-size)); font-weight: var(--metadata-title-weight, var(--font-semibold)); color: var(--metadata-title-color, var(--text-normal)); margin-block-end: var(--size-4-2); }
.metadata-property { display: flex; align-items: center; gap: var(--size-4-2); padding: var(--metadata-property-padding, var(--size-2-1) 0); }
.metadata-property-key { display: flex; align-items: center; gap: var(--size-2-3); flex: none; width: var(--metadata-label-width, 9em); color: var(--metadata-label-text-color); font-size: var(--metadata-label-font-size); }
.metadata-property-icon { display: flex; color: var(--metadata-label-text-color); --icon-size: var(--icon-s, 16px); }
.metadata-property-key-input { all: unset; min-width: 0; color: inherit; font: inherit; }
.metadata-property-value { display: flex; flex-wrap: wrap; flex: 1; min-width: 0; color: var(--metadata-input-text-color); font-size: var(--metadata-input-font-size); }
.multi-select-container { display: flex; flex-wrap: wrap; gap: var(--size-2-2); }
.multi-select-pill { display: flex; align-items: center; background-color: var(--pill-background); border: var(--pill-border-width) solid var(--pill-border-color); border-radius: var(--pill-radius); color: var(--pill-color); font-weight: var(--pill-weight); padding: var(--pill-padding-y) 0; line-height: 1; }
.multi-select-pill-content { margin-inline: var(--pill-padding-x); }
.metadata-property[data-property-key="tags"] .multi-select-pill { background-color: var(--tag-background); border-color: var(--tag-border-color); color: var(--tag-color); }
`;
