# Share as a web page: implementation plan

This document contains the steps to share a note or a folder through a link, with persons who
have no account. The render test on the Mac ([Results](#results-of-the-render-test)) and the
format (step 1) are done. The test plugin is in
`packages/plugin/scripts/spike-render/` (`npm run spike:render -- <vault>`). Before you use the
names below, compare them with the code.

**Contents**

- [Goal](#goal)
- [How it works](#how-it-works)
- [What the operator can still see](#what-the-operator-can-still-see)
- [The design](#the-design)
- [Results of the render test](#results-of-the-render-test)
- [Steps](#steps)
- [Decided](#decided)
- [Decided against](#decided-against)
- [Open questions](#open-questions)

## Goal

A user shares a **fixed snapshot** of a note or a folder. Each person who has the link can open
it in a browser. The page looks as the notes look in the user's Obsidian, with the theme and the
CSS snippets of that vault.

- The snapshot never changes. A new version of the notes needs a new link.
- The snapshot is deleted at a date that the user selects, or never.
- The operator of the service cannot read the snapshot. Thus this function agrees with
  [sealed repos](encryption-plan.md).

**Not included:**

- Changes by the persons who open the link. A web page is only for reading.
- Protection from a person who has the link. They can keep a copy.
- Scripts in the page. The page shows the result that Obsidian rendered, for example a Mermaid
  diagram as a picture, but it is not interactive.

**Compared with Obsidian Publish.** Publish uploads the Markdown files and renders them in the
browser of the reader. Thus the output of community plugins, for example Dataview, is not on the
page. A site has its own `publish.css`, and does not use the theme or the snippets of the vault.
Obsidian can read the notes. A site stays until the user removes the notes, and a password applies
to the full site. This plan renders on the device. Thus the page looks as the reading view, and
includes the output of plugins. The service cannot read the page, and each link has its own date
of deletion.

## How it works

```mermaid
sequenceDiagram
  participant D as Device of the user
  participant S as Vault Colab service
  participant B as Browser of a reader
  D->>D: Render the notes, collect the CSS and the pictures
  D->>D: Encrypt with a random key
  D->>S: Upload the encrypted snapshot
  S-->>D: id
  D->>D: Link = https://service/s/{id}#{key}
  B->>S: GET /s/{id} (the browser does not send #{key})
  S-->>B: Viewer page, the same for all snapshots
  B->>S: GET the encrypted snapshot
  B->>B: Decrypt with the key from the link, show the page
```

1. The user selects **Share as web page…** in the menu of a note or a folder. The dialog asks for
   the time until the snapshot is deleted: one day, one week, one month, or never.
2. The device renders the notes, makes one bundle, encrypts it, and uploads it.
3. The dialog shows the link with **Copy**. **Manage shares** lists all the links of the user, with
   **Copy link** and **Delete**.

## What the operator can still see

Tell this to the users.

- which user made a snapshot, its size, and when it was made and when it is deleted
- when a snapshot is opened, and from which address
- **the content, if the operator changes the viewer page.** The browser gets the code that
  decrypts from the service. An operator who changes this code can get the key of each link that a
  reader opens after the change. All encryption in web pages has this limit, for example PrivateBin
  and Excalidraw.

## The design

### Rendering on the device

- `MarkdownRenderer.render` renders each note into an element that is not visible. This is the
  same renderer as the reading view. Thus callouts, math, embeds of other notes and the output of
  community plugins, for example Dataview, are in the snapshot.
- Some parts finish after the promise of `render`, for example Mermaid. The device waits until the
  element did not change for a short time, with a maximum time.
- **Blocks.** The reading view puts each block into a `div` with the class `el-<tag>`, for example
  `div.el-p > p`. The renderer does not do this, but themes use these `div`s. Minimal uses them for
  the line width. Thus the device adds them.
- **Properties** are not a part of the renderer. The device makes the same elements as the reading
  view (`metadata-container`, `metadata-property`, `multi-select-pill`). The key is a `readonly`
  `<input>`, as in Obsidian, because its CSS gives the space after the icon. The pills have no
  remove button. Thus the page adds the space after the text that the button gives in Obsidian.
- **Folded callouts are unfolded**, because the page has no scripts to open them. The device
  removes `is-collapsed`, the `display: none` of the content and the fold arrow.
- **Pictures** have `app://` addresses. The device reads each file from the vault and writes it into
  the page as a `data:` URL. It also downloads pictures from the internet and writes them into the
  page. Thus the page loads nothing from other hosts. Other attachments, for example PDF, audio and
  video, become their name as text.
- **Links.** A link to a note in the snapshot opens that note. A link to a different note becomes
  its text. External links open in a new tab, without the referrer.
- **Embeds of notes outside the folder.** Obsidian renders them into the note. Thus their content
  goes into the snapshot. Before the upload, the dialog lists these files.
- The device removes all `<script>`, all event attributes, `<iframe>`, `<object>`, `<embed>` and
  `<form>`, and all addresses that are not `data:`, `https:` or an anchor. The renderer of Obsidian
  already removes scripts, event attributes and `javascript:` links. The removal on the device is a
  second layer, and the sandbox of the viewer is the protection that counts.

### The look

- The device collects the CSS rules of the document from `document.styleSheets`: the CSS of
  Obsidian, the theme, the snippets and the styles of plugins.
- It keeps only the rules that match an element of the snapshot, the rules for `:root` and `body`
  with the CSS variables, and the fonts that the snapshot uses. Fonts become `data:` URLs.
- **Fonts.** A font is in the snapshot only if an element of the snapshot names it before the first
  system font (`ui-sans-serif`, `ui-monospace`, `system-ui` and similar). Obsidian names Inter and
  Source Code Pro only after the system fonts. Thus the reader sees the system font of their
  computer, as Obsidian on that computer does. The fonts of MathJax and of a theme stay in.
- The class and `style` attributes of `html` and `body` go into the page. Obsidian keeps settings
  there, for example the font size.
- The page has the structure of the reading view, for example
  `body.theme-dark > div.markdown-preview-view.markdown-rendered`, and the classes of the `body` of
  Obsidian. Thus the selectors of the theme match.
- A folder gets a list of its notes at the side, similar to the file explorer.

### The bundle

- One HTML document that contains all the notes, the CSS and the pictures.
- **Navigation without scripts and without links.** For each note there is a hidden radio button at
  the start of `body`. The list of notes and the links between notes are `<label>`s for these
  buttons. The CSS shows the note of the selected button, and marks its row in the list. Links to
  `#note-2` did not operate in Safari in the sandboxed frame. Labels do not navigate, and thus do not
  depend on the browser. A reader cannot open a link to one note of a folder, and the back button
  does not go to the previous note.
- The device compresses it with `CompressionStream` and encrypts it with AES-256-GCM through
  WebCrypto. A header contains the version of the format.
- The key has 256 random bits. It is only in the link, after `#`. Browsers do not send that part to
  the service, and it is not in the access logs or the `Referer`.
- The plugin keeps the id, the key, the title and the date of deletion in its `data.json`. Thus
  **Copy link** also operates on the other devices of the user. The Git repo then contains the key.
  This is correct, because the repo contains the readable notes.

### The service

- A new table `snapshots`: `id` (128 random bits, as text), `user_id`, `size_bytes`, `created_at`,
  `expires_at` (empty for never). The encrypted file is in the data folder, with the id as its name.
- The service deletes a snapshot at `expires_at`, when its user deletes it, and when the account is
  deleted.
- The admin page lists the snapshots with the user, the size and the date of deletion, and can
  delete them. It never shows the content.

| Method and path | Caller | Function |
| --- | --- | --- |
| `POST /snapshots?expires=` | all users | The encrypted bundle as raw bytes. Returns `{id}` |
| `GET /snapshots` | all users | The user's snapshots, without content |
| `DELETE /snapshots/{id}` | the user of the snapshot, or the admin | Delete it immediately |
| `GET /s/{id}` | all clients, no session | The viewer page. `410` with a short page if the snapshot was deleted |
| `GET /s/{id}/data` | all clients, no session | The encrypted bundle |

### The viewer page

- It is static and the same for all snapshots. Its script reads the key after `#`, gets the bundle,
  decrypts it, and shows it.
- **The content goes into an `<iframe sandbox>` as a `blob:` URL, without `allow-scripts`,
  `allow-same-origin` and `allow-forms`.** Not `srcdoc`: in a `srcdoc` frame, an anchor link, for
  example to a footnote, goes to the address of the viewer, and the frame loads the viewer again.
  The service cannot examine the encrypted content. Thus the viewer must also be safe if the user
  who made the snapshot has bad intentions. In the frame,
  the content cannot run code on the domain of the service, cannot read its storage, and cannot
  send a form, for example a false login page. External links need `allow-popups` and
  `allow-popups-to-escape-sandbox`, and `target="_blank"`. The CSP blocks a link that opens in the
  frame.
- Headers: a CSP as strict as the admin page, with `img-src data:`, `font-src data:`,
  `frame-src blob:` and `style-src 'unsafe-inline'`. The `blob:` document gets this CSP. Thus the
  content loads nothing from other hosts, also no tracking pictures. The snapshot needs
  `'unsafe-inline'` for its `<style>` and its `style` attributes. Without scripts, this does not
  permit an attack. Also `Referrer-Policy: no-referrer`, `X-Robots-Tag: noindex` and
  `Cache-Control: no-store`.
- The routes without a session have a rate limit for each address. Downloads of `/s/{id}/data`
  count in the limit for all users together ([File transfers](design/security.md)).

## Results of the render test

The test plugin rendered the test notes in the two dev vaults on the Mac, with Obsidian 1.15. Alice
has the default theme. Bob has Minimal and a CSS snippet. Chrome and Safari showed the result in
the viewer.

- **The look.** The page looks as the reading view, with the theme and the snippet: callouts,
  tasks, tables, math, the Mermaid diagram, code with colors, the picture, embedded notes,
  footnotes and the properties.
- **Time.** Each note took approximately 0.5 seconds. Almost all of it is the wait for the end of
  the rendering.
- **Size.** Less than 10% of the CSS rules stay. A note with math and a picture is approximately
  370 KB before compression: CSS rules 90 KB (110 KB with Minimal), the MathJax fonts 165 KB
  (220 KB as base64), the picture 32 KB. With the bundled fonts of Obsidian, it was 2.5 MB.
- **Navigation.** With labels, the list of notes and the links between notes operate in the
  sandboxed frame, in Chrome and in Safari. With links to `#note-2`, they operated only in Chrome.
- **A hostile snapshot** contained a `<script>`, an event attribute, an external picture, CSS with
  external addresses, a stylesheet link, a frame, a meta refresh and a form. A local server
  recorded all requests. In the viewer, no script ran, and there was no request. A click on
  **Log in** sent nothing. A link that opens in the frame was blocked. A link with
  `target="_blank"` opened in a new tab.

These tests remain:

- the same test on the phone and on the iPad
- a theme with its own fonts, and a community plugin that renders, for example Dataview
- a large folder, for the time and the size
- footnote links in Safari
- the viewer in Firefox

## Steps

`S`, `M`, `L` and `!` are the same as in [TODO.md](../TODO.md). Each step is committed with its tests
before the next step.

**0. Render in the test plugin** (`S`, with the owner)

- Done on the Mac ([Results](#results-of-the-render-test)). The tests that remain are in the list
  there. On a device, install the test plugin with `npm run spike:render -- <vault>`, and use
  **Share as web page (test)** in the menu of a note or a folder. The files go to
  `.obsidian/plugins/render-spike/out/`.

**1. The format** (`M`)

- Done. `packages/shared/src/snapshot.ts` has `newSnapshotKey`, `snapshotLink`, `sealSnapshot`
  and `openSnapshot`. The file is the header `VCSN` with the version byte, a 12-byte IV, and the
  AES-256-GCM of the gzip of the document. The header is the additional data of GCM.
- **Check:** `packages/shared/test/snapshot.test.ts`. Each changed byte, an incorrect key, and
  encrypted content that is not gzip give a `SnapshotError`.

**2. The service** (`! M`)

- The table, the routes, the deletion at the date, and the limits.
- The viewer page with the sandboxed frame, as a second page next to the admin page.
- **Check:** a bundle with `<script>`, event attributes, a `<form>` and an external picture runs no
  code, sends no form and loads nothing. An expired snapshot gives `410`.

**3. The plugin** (`M`)

- The rendering, the removal of unsafe parts, the menu items, the dialog, and the list in
  **Manage shares**.
- **Check:** a smoke test in the two dev vaults, with a note and with a folder.

**4. The documents** (`S`)

- Move the design to [docs/design/](design/), and add the routes without a session to
  [On the public internet](design/security.md#on-the-public-internet). Add the function to the
  user guide. Delete this plan.

## Decided

- The device renders the snapshot, not the service. Thus it looks as in Obsidian, and the operator
  cannot read it.
- A snapshot never changes.
- A user can share one note or a folder.
- The user selects when the snapshot is deleted, or never.
- Folded callouts are unfolded in the snapshot.

## Decided against

| Alternative | Reason against it |
| --- | --- |
| The service renders the notes from its working copy | The service must read the notes. This is against the goal of sealed repos. It also does not look as in Obsidian of the user |
| Obsidian in the browser | Obsidian has no web version |
| A snapshot that changes with the notes | The user wants to send a fixed state |
| The key or a token in the path of the link | Access logs and the `Referer` then contain it |
| Scripts in the snapshot | The content then runs code on the domain of the service |

## Open questions

- **The CSS of Obsidian in a public page.** Most themes need the CSS of Obsidian, and the snapshot
  contains the rules from it that the notes use. Is this permitted? The alternative is our own base
  CSS that uses the same CSS variables, with the CSS of the theme. This looks less similar.
- **Notes from a folder shared with the user.** Can a recipient share them as a web page? The
  recipient can copy them in any case. But the owner possibly does not expect it.
  Recommendation: only notes of the user's own repos.
- **Size.** A maximum size for a snapshot, and a maximum for each user. Snapshots that are never
  deleted stay on the disk.
- **Backups.** If the backups contain the snapshots, a restore brings back snapshots that were
  deleted. Recommendation: do not include them. The device can make a snapshot again.
- **A password** in addition to the key. It helps when a person forwards the link without the
  password. Not in the first version.
