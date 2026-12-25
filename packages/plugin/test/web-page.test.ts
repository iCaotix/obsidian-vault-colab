// @vitest-environment jsdom
import type { OwnSnapshotInfo, SnapshotShare } from '@vault-collab/shared';
import { describe, expect, it } from 'vitest';
import {
  escapeHtml,
  expandCallouts,
  isAppSheet,
  isInternetUrl,
  localWebPages,
  movedWebPages,
  type PageNote,
  pageBody,
  pageDocument,
  rootAttributes,
  sanitize,
  splitSelectors,
  variablesRule,
  type WebPageEntry,
  wrapBlocks,
} from '../src/web-page.ts';
import { BASE_CSS } from '../src/web-page-css.ts';

// docs/design/web-pages.md, Rendering on the device and The bundle.

const fragment = (html: string) => {
  const div = document.createElement('div');
  div.innerHTML = html;
  return div;
};

describe('sanitize', () => {
  it('removes the parts that can run code, send a form or load from other hosts', () => {
    const root = fragment(`
      <script>alert(1)</script>
      <p onclick="alert(2)" onmouseover="x()">text</p>
      <iframe src="https://evil.example"></iframe>
      <object data="x.swf"></object><embed src="x"><link rel="stylesheet" href="https://evil.example/a.css">
      <meta http-equiv="refresh" content="0;url=https://evil.example"><base href="https://evil.example/">
      <form action="https://evil.example/login"><input name="password"><button>Log in</button></form>
      <img id="external" src="https://tracker.example/pixel.png">
      <img id="inline" src="data:image/png;base64,AAAA">
      <a id="js" href="javascript:alert(3)">js</a>
      <a id="http" href="http://example.com">http</a>
      <a id="https" href="https://example.com">https</a>
      <a id="anchor" href="#fn-1">1</a>
      <svg><a id="svg" xlink:href="javascript:alert(4)">x</a></svg>
      <div id="bg" style="color: red; background: url(https://tracker.example/b.png)"></div>
      <div id="bgdata" style="background: url(data:image/png;base64,AAAA)"></div>
      <div id="edit" contenteditable="true"></div>
      <input id="task" type="checkbox" checked>
      <button class="copy-code-button">Copy</button>
    `);
    sanitize(root);
    const html = root.innerHTML;
    for (const gone of [
      '<script',
      '<iframe',
      '<object',
      '<embed',
      '<link',
      '<meta',
      '<base',
      '<form',
      'copy-code-button',
    ]) {
      expect(html, gone).not.toContain(gone);
    }
    expect(html).not.toMatch(/\bon\w+=/);
    expect(root.querySelector('#external')?.hasAttribute('src')).toBe(false);
    expect(root.querySelector('#inline')?.getAttribute('src')).toBe('data:image/png;base64,AAAA');
    expect(root.querySelector('#js')?.hasAttribute('href')).toBe(false);
    expect(root.querySelector('#http')?.hasAttribute('href')).toBe(false);
    expect(root.querySelector('#https')?.getAttribute('href')).toBe('https://example.com');
    expect(root.querySelector('#anchor')?.getAttribute('href')).toBe('#fn-1');
    expect(root.querySelector('#svg')?.attributes.length).toBe(1);
    expect(root.querySelector('#bg')?.getAttribute('style')).toBe('color: red; background: none');
    expect(root.querySelector('#bgdata')?.getAttribute('style')).toContain('data:image/png');
    expect(root.querySelector('#edit')?.hasAttribute('contenteditable')).toBe(false);
    expect(root.querySelector('#task')?.hasAttribute('disabled')).toBe(true);
  });
});

describe('expandCallouts', () => {
  it('unfolds folded callouts and removes their fold arrow', () => {
    const root = fragment(
      '<div class="callout is-collapsible is-collapsed"><div class="callout-title">T<div class="callout-fold"></div></div><div class="callout-content" style="display: none;">C</div></div>',
    );
    expandCallouts(root);
    const callout = root.querySelector('.callout')!;
    expect(callout.className).toBe('callout');
    expect(root.querySelector('.callout-fold')).toBeNull();
    expect(root.querySelector<HTMLElement>('.callout-content')?.style.display).toBe('');
  });
});

describe('wrapBlocks', () => {
  it('puts each block into a div with the class el-<tag>, as the reading view does', () => {
    const sizer = fragment(
      '<div class="mod-header"></div><p>a</p><pre class="frontmatter"></pre><section class="footnotes"></section>',
    );
    wrapBlocks(sizer);
    expect(sizer.innerHTML).toBe(
      '<div class="mod-header"></div><div class="el-p"><p>a</p></div><div class="el-pre mod-frontmatter mod-ui"><pre class="frontmatter"></pre></div><div class="el-section mod-footnotes"><section class="footnotes"></section></div>',
    );
  });
});

describe('splitSelectors', () => {
  it('splits only at the commas of the top level', () => {
    expect(splitSelectors('a, b:is(.c, .d) > e, [data-x="1,2"]')).toEqual(['a', 'b:is(.c, .d) > e', '[data-x="1,2"]']);
  });
});

describe('the page', () => {
  const notes: PageNote[] = [
    { id: 'note-1', label: 'Main <note>', html: '<div id="note-1" class="snapshot-note">one</div>' },
    { id: 'note-2', label: 'Sub/Second', html: '<div id="note-2" class="snapshot-note">two</div>' },
  ];

  it('has a radio button for each note, the first one selected, and labels in the list of notes', () => {
    const doc = new DOMParser().parseFromString(pageBody(notes), 'text/html');
    const radios = Array.from(doc.querySelectorAll<HTMLInputElement>('input.snapshot-radio'));
    expect(radios.map((r) => [r.id, r.checked])).toEqual([
      ['show-note-1', true],
      ['show-note-2', false],
    ]);
    expect(Array.from(doc.querySelectorAll('nav label'), (l) => [l.getAttribute('for'), l.textContent])).toEqual([
      ['show-note-2', 'Second'],
      ['show-note-1', 'Main <note>'],
    ]);
    expect(doc.querySelector('.markdown-reading-view')?.children).toHaveLength(2);
  });

  it('lists the notes as a tree, the folders first, with only the folders of the first note open', () => {
    const labels = ['A/B/Deep', 'A/Note 10', 'A/Note 2', 'C & <D>/A/Other', 'Top'];
    const tree = labels.map((label, i): PageNote => ({ id: `note-${i + 1}`, label, html: '' }));
    const doc = new DOMParser().parseFromString(pageBody(tree), 'text/html');
    const rows = (parent: Element): unknown[] =>
      Array.from(parent.children, (row) =>
        row.matches('details')
          ? [
              row.querySelector(':scope > summary')?.textContent,
              row.hasAttribute('open'),
              rows(row.querySelector(':scope > .nav-folder-children')!),
            ]
          : row.textContent,
      );
    expect(rows(doc.querySelector('.nav-files-container')!)).toEqual([
      ['A', true, [['B', true, ['Deep']], 'Note 2', 'Note 10']],
      ['C & <D>', false, [['A', false, ['Other']]]],
      'Top',
    ]);
  });

  it('has no list of notes for one note', () => {
    expect(pageBody(notes.slice(0, 1))).not.toContain('<nav');
  });

  it('is one document without scripts, with the title as text and the CSS of the vault', () => {
    const html = pageDocument({
      title: 'A & <B>',
      notes,
      body: pageBody(notes),
      css: 'body { color: red; } .x::after { content: "</style><script>alert(1)</script>"; }',
      htmlAttrs: 'class="theme-dark"',
      bodyAttrs: 'class="theme-dark mod-macos"',
    });
    const doc = new DOMParser().parseFromString(html, 'text/html');
    expect(doc.title).toBe('A & <B>');
    expect(doc.querySelectorAll('script')).toHaveLength(0);
    expect(doc.querySelectorAll('style')).toHaveLength(2);
    expect(doc.body.className).toBe('theme-dark mod-macos');
    expect(html).toContain('#show-note-2:checked ~ .app-container #note-2');
  });

  it('keeps the class and style attributes of html and body, without the focus state', () => {
    const el = document.createElement('body');
    el.className = 'theme-dark is-focused mod-macos';
    el.setAttribute('style', '--font-text-size: 18px; font-family: "x"');
    expect(rootAttributes(el)).toBe(
      'class="theme-dark mod-macos" style="--font-text-size: 18px; font-family: &#34;x&#34;"',
    );
    expect(escapeHtml(`<a href="x">'&`)).toBe('&#60;a href=&#34;x&#34;&#62;&#39;&#38;');
  });
});

describe('the CSS of a page', () => {
  it('never contains the sheets of Obsidian itself, only those of themes, snippets and plugins', () => {
    expect(isAppSheet('app://obsidian.md/app.css', 'app://obsidian.md')).toBe(true);
    expect(isAppSheet('http://localhost/lib/x.css', 'http://localhost')).toBe(true);
    expect(isAppSheet(null, 'app://obsidian.md')).toBe(false);
    expect(isAppSheet('https://fonts.example/css', 'app://obsidian.md')).toBe(false);
  });

  it('reads the files of the vault through the WebView, also on Android, where they are at http://localhost', () => {
    const android = 'http://localhost/_capacitor_file_/storage/emulated/0/Vault/a.png?1700000000';
    expect(isInternetUrl(android, 'http://localhost')).toBe(false);
    expect(isInternetUrl('capacitor://localhost/_capacitor_file_/a.png', 'capacitor://localhost')).toBe(false);
    expect(isInternetUrl('app://abc/Users/me/Vault/a.png?1', 'app://obsidian.md')).toBe(false);
    expect(isInternetUrl('https://example.com/a.png', 'http://localhost')).toBe(true);
    expect(isInternetUrl('http://localhost:8080/a.png', 'http://localhost')).toBe(true);
  });

  it('writes the values of the CSS variables, without values that could end the rule', () => {
    expect(
      variablesRule('body', [
        ['--text-normal', '#dadada'],
        ['--font-text', '"Inter", sans-serif'],
        ['--empty', ''],
        ['--bad', 'red} body { display: none'],
        ['--worse', '</style><script>'],
      ]),
    ).toBe('body { --text-normal: #dadada; --font-text: "Inter", sans-serif; }\n');
    expect(variablesRule('.x', [])).toBe('');
  });

  it('has a base CSS that loads nothing from other hosts and does not end its style element', () => {
    expect(BASE_CSS).not.toMatch(/<\/style/i);
    for (const url of BASE_CSS.matchAll(/url\(\s*["']?([^"')]+)/g)) expect(url[1]).toMatch(/^data:/);
  });

  it('puts the list of notes above the note on a narrow screen', () => {
    const style = document.createElement('style');
    style.textContent = BASE_CSS;
    document.head.append(style);
    const media = Array.from(style.sheet!.cssRules).find((r) => r instanceof CSSMediaRule) as CSSMediaRule;
    style.remove();
    expect(Array.from(media.cssRules, (r) => (r as CSSStyleRule).selectorText)).toEqual([
      '.workspace',
      '.snapshot-nav',
    ]);
  });

  it('hides the frontmatter block and the fold controls, but not a note with properties', () => {
    const style = document.createElement('style');
    style.textContent = BASE_CSS;
    document.head.append(style);
    const root = fragment(
      '<div class="markdown-preview-view markdown-rendered"><div class="markdown-preview-sizer mod-frontmatter mod-ui">' +
        '<div class="el-pre mod-frontmatter mod-ui"><pre class="frontmatter">a: 1</pre></div>' +
        '<div class="el-h2"><h2>T<div class="heading-collapse-indicator collapse-indicator"></div></h2></div>' +
        '<div class="el-p"><p>text</p></div></div></div>',
    );
    document.body.append(root);
    const display = (selector: string) => getComputedStyle(root.querySelector(selector)!).display;
    try {
      expect(display('.markdown-preview-sizer')).not.toBe('none');
      expect(display('.el-p')).not.toBe('none');
      expect(display('.el-pre')).toBe('none');
      expect(display('pre.frontmatter')).toBe('none');
      expect(display('.collapse-indicator')).toBe('none');
    } finally {
      root.remove();
      style.remove();
    }
  });
});

describe('the list of web pages', () => {
  const share = (path: string | null, vault_id: number | null = 5): SnapshotShare => ({
    key: 'k',
    title: 'T',
    path,
    vault_id,
  });
  const page = (id: string, own: SnapshotShare | null): OwnSnapshotInfo => ({
    id,
    size_bytes: 10,
    created_at: '2026-12-01T00:00:00Z',
    updated_at: null,
    expires_at: null,
    share: own,
  });
  const entry = (service = 'https://a', username = 'anna'): WebPageEntry => ({
    key: 'k',
    service,
    username,
    title: 'T',
    created_at: '2026-12-01T00:00:00Z',
  });

  it('sends the keys that only this device has, and forgets those of deleted pages, but not of a different login', () => {
    const local = {
      here: entry(),
      moved: entry('https://old-address'),
      sent: entry(),
      deleted: entry(),
      otherService: entry('https://b'),
      otherUser: entry('https://a', 'bob'),
    };
    const pages = [page('here', null), page('moved', null), page('sent', share(null)), page('unknown', null)];
    expect(localWebPages(pages, local, { service: 'https://a', username: 'anna' })).toEqual({
      send: ['here', 'moved'],
      forget: ['sent', 'deleted'],
    });
  });

  it('follows the renames of notes and folders in the vault of the page', () => {
    const pages = [
      page('note', share('Trip/Rome.md')),
      page('folder', share('Trip')),
      page('otherVault', share('Trip/Rome.md', 6)),
      page('noPath', share(null)),
      page('noKey', null),
    ];
    const moved = movedWebPages(
      pages,
      [
        ['Trip/Rome.md', 'Trip/Roma.md'],
        ['Trip', 'Italy'],
        ['Trip/Roma.md', 'Italy/Roma.md'],
      ],
      5,
    );
    expect(moved).toEqual([
      { id: 'note', share: { key: 'k', title: 'Roma', path: 'Italy/Roma.md', vault_id: 5 } },
      { id: 'folder', share: { key: 'k', title: 'Italy', path: 'Italy', vault_id: 5 } },
    ]);
    expect(movedWebPages(pages, [['x.md', 'y.md']], 5)).toEqual([]);
  });
});
