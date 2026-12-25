# Web pages

A user shares a **fixed snapshot** of a note or a folder through a link. Each person who has the
link can open it in a browser, also without an account. The page looks as the notes look in the
user's Obsidian, with the theme and the CSS snippets of that vault.

- The snapshot changes only when the user clicks **Update**. The link stays the same.
- The service deletes the snapshot after one day, one week or one month, or never. The user can
  delete it earlier.
- All the devices of the user can copy the link, update the page and delete it. Thus the service
  keeps the key, and the operator of the service can read the page, as the notes of a connected
  repo.

**Not included:**

- Changes by the persons who open the link. A web page is only for reading.
- Protection from a person who has the link. They can keep a copy.
- Scripts in the page. The page shows the result that Obsidian rendered, for example a Mermaid
  diagram as a picture, but it is not interactive.
- A password in addition to the key.

**Compared with Obsidian Publish.** Publish uploads the Markdown files and renders them in the
browser of the reader. Thus the output of community plugins, for example Dataview, is not on the
page. A site has its own `publish.css`, and does not use the theme or the snippets of the vault.
Obsidian can read the notes. Here, the device renders the page. Thus the page looks as the reading
view, and includes the output of plugins. The file of a page is encrypted, and each link has its
own date of deletion.

**Contents**

- [How it works](#how-it-works)
- [What the operator can see](#what-the-operator-can-see)
- [Rendering on the device](#rendering-on-the-device)
- [The look](#the-look)
- [The bundle](#the-bundle)
- [The service](#the-service)
- [The viewer page](#the-viewer-page)
- [Tests](#tests)
- [Decided against](#decided-against)

## How it works

```mermaid
sequenceDiagram
  participant D as Device of the user
  participant S as Vault Collab service
  participant B as Browser of a reader
  D->>D: Render the notes, collect the CSS and the pictures
  D->>D: Compress, and encrypt with a random key
  D->>S: POST /snapshots {size, expires_days, key, title, path}
  S-->>D: id
  D->>S: The encrypted bytes, in pieces
  D->>D: Link = https://service/s/{id}#{key}
  B->>S: GET /s/{id} (the browser does not send #{key})
  S-->>B: Viewer page, the same for all snapshots
  B->>S: GET /s/{id}/data
  B->>B: Decrypt with the key from the link, show the page
```

1. The user selects **Share as web page…** in the menu of a note or a folder, or the command for
   the current note. The dialog asks for the time until the service deletes the page.
2. The device renders the notes and makes one HTML document. If an embed puts a note from
   outside the note or folder into the page, the dialog lists these notes and asks first.
3. The device encrypts and uploads the document. The dialog shows the link with **Copy link**.
4. **Web pages** in the settings lists the user's pages, with **Copy link**, **Update** and
   **Delete**.

**Update** renders the same note or folder again, encrypts it with the same key and a new IV, and
replaces the file on the service. Each device with the vault of the page can do this. With automatic
sync, the device syncs first. Thus a device that was off for some days does not publish an old
version. The time of deletion does not change.

The path follows a rename in Obsidian. The device that renames the note or the folder sends the new
path to the service, also later if it had no connection (`webPageRenames` in `data.json`). After a
rename by a different Git client, **Update** tells that the note is not there.

Only notes of the user's own repo can become a web page. A recipient of a shared folder can copy
its notes, but the owner possibly does not expect a web page of them.

## What the operator can see

The dialog tells this to the user.

- **the content.** The service keeps the key of each page. The operator can already read all the
  connected vaults ([Non-goals](../design.md#non-goals)). A page adds only the notes and pictures
  that do not sync, for example those on the ignore list.
- which user made a page, its size, and when it was made and when it is deleted
- when a page is opened, and from which address
- **On plain HTTP, all persons on the network** between a reader and the service can change the
  viewer page, and thus read the page. On the way between a device and the service, they can also
  read the key. The dialog then tells this.

## Rendering on the device

`obsidian/render.ts` renders, and `web-page.ts` makes the document. The second part uses only the
DOM. Thus the tests can run it in jsdom.

- `MarkdownRenderer.render` renders each note into an element that is not visible. This is the
  same renderer as the reading view. Thus callouts, math, embeds of other notes and the output of
  community plugins are in the page.
- Some parts finish after the promise of `render`, for example Mermaid and the output of Dataview.
  The device renders all the notes first. Then it waits one time, until no note changed for
  1.5 seconds, with a maximum time that increases with the number of notes. A wait for each note
  used most of the time of a large folder.
- **Blocks.** The reading view puts each block into a `div` with the class `el-<tag>`, for example
  `div.el-p > p`. The renderer does not do this, but themes use these `div`s. Minimal uses them for
  the line width. Thus the device adds them.
- **Properties** are not a part of the renderer. The device makes the same elements as the reading
  view (`metadata-container`, `metadata-property`, `multi-select-pill`). The key is a `readonly`
  `<input>`, as in Obsidian, because its CSS gives the space after the icon. The pills have no
  remove button. Thus the page adds the space after the text that the button gives in Obsidian.
- **Folded callouts are unfolded**, because the page has no scripts to open them.
- **Pictures** have `app://` addresses. The device reads each file from the vault and writes it into
  the page as a `data:` URL. It also downloads pictures from the internet and writes them into the
  page. Thus the page loads nothing from other hosts. A picture that the device cannot read is not
  in the page, and the dialog tells this. Other attachments, for example PDF, audio and video,
  become their name as text.
- **Links.** A link to a note of the page opens that note. A link to a different note becomes its
  text. External links open in a new tab, without the referrer.
- The device removes all `<script>`, all event attributes, `<iframe>`, `<object>`, `<embed>`,
  `<form>`, `<link>`, `<meta>` and `<base>`, and all addresses that are not `data:` pictures,
  `https:`, `mailto:` or an anchor. The renderer of Obsidian already removes scripts, event
  attributes and `javascript:` links. The removal on the device is a second layer. The sandbox of
  the viewer is the protection that counts.

## The look

- **The page does not contain the CSS of Obsidian.** It has three parts:
  1. The values of all CSS variables, as the vault computes them: on `body`, and those of the
     reading view that are different. Thus the page has the colors, sizes and fonts of the theme
     and of the settings.
  2. Our own base CSS (`web-page-css.ts`). It gives the reading view its form with these
     variables: headings, lists, tasks, callouts, tables, code, embeds, properties, and the list
     of notes. The check mark of a task and the icon of an external link are our own.
  3. The rules of the theme, the snippets and the plugins from `document.styleSheets`, and the CSS
     of MathJax. The device keeps only the rules that match an element of the page, and the fonts
     that the page uses. The sheets on the origin of Obsidian itself, for example `app.css`, stay
     out. A sheet from a different host, for example the web fonts of a theme, cannot be read by
     the script. Thus the device gets its text again and parses it.
- Each callout gets its color as a `style` attribute, because the base CSS has no rule for each
  type of callout.
- Fonts and pictures in the CSS become `data:` URLs.
- **Fonts.** A font is in the page only if an element names it before the first system font
  (`ui-sans-serif`, `ui-monospace`, `system-ui` and similar). Obsidian names Inter and Source Code
  Pro only after the system fonts. Thus the reader sees the system font of their computer, as
  Obsidian on that computer does. The fonts of MathJax and of a theme stay in.
- The class and `style` attributes of `html` and `body` go into the page. Obsidian keeps settings
  there, for example the font size.
- The page has the structure of the reading view, for example
  `body.theme-dark > div.markdown-preview-view.markdown-rendered`. Thus the selectors of the theme
  match.
- A folder gets a list of its notes at the side, as a tree similar to the file explorer: the
  subfolders, then the notes. On a narrow screen, the list is above the note.

## The bundle

- One HTML document contains all the notes, the CSS and the pictures.
- **Navigation without scripts and without links.** For each note there is a hidden radio button at
  the start of `body`. The list of notes and the links between notes are `<label>`s for these
  buttons. The CSS shows the note of the selected button, and marks its row in the list. Links to
  `#note-2` do not operate in Safari in the sandboxed frame. Labels do not navigate, and thus do not
  depend on the browser. A reader cannot open a link to one note of a folder, and the back button
  does not go to the previous note.
- **Folders in the list** are `<details>` elements, which open and close without scripts. At the
  start, only the folders of the first note are open. A link cannot open the folder of its note.
  Thus a closed folder gets the mark of the selected note in it.
- **The file** (`shared/src/snapshot.ts`): the header `VCSN` with a version byte, a 12-byte random
  IV, then AES-256-GCM of the gzip of the UTF-8 document. The header is the additional data of GCM.
  Thus a change to any byte, or an incorrect key, gives an error. The code uses WebCrypto and
  `CompressionStream`, which Node, Obsidian mobile and browsers have. A browser has WebCrypto only
  on HTTPS and on localhost. On plain HTTP, the viewer decrypts with
  [`@noble/ciphers`](https://github.com/paulmillr/noble-ciphers) in its script.
- **The key** has 256 random bits, as base64url. In the link, it is after `#`. Browsers do not send
  that part to the service, and it is not in the access logs or the `Referer`.
- **All the devices of the user have the key.** The service keeps the key, the title and the path of
  each page, encrypted with the master key as the credentials of the repos, and the vault. `/me`
  gives them only to the user of the page. The list of the admin does not contain them. The link
  starts with the URL of the service on the device that copies it.
- **What the encryption protects.** A person who finds an id, or who gets the files of `snapshots/`
  or the database without the master key, cannot read a page. The operator has the master key.
- **A key that only one device has** is in `webPages` of its `data.json`, and the service has no key
  for the page. That device sends the key after its next `/me`, and then deletes it. The path of
  such a page is not known. Thus it has no **Update**.

## The service

The encrypted files are in `snapshots/` in the data folder, with the id as the name. The table
`snapshots` ([Data model](data-model.md)) has the size, the bytes that came, the times and the user.

| Method and path | Caller | Function |
| --- | --- | --- |
| `POST /snapshots` | users of this service | `{size_bytes, expires_days, share}`, `expires_days` from 1 to 3660 or null for never. `share` is `{key, title, path, vault_id}`. Returns the `SnapshotInfo` with its `id` (128 random bits, base64url). `413 snapshot_too_large`, `409 snapshot_quota`, `403 pages_off` |
| `POST /snapshots/{id}/data?offset=` | the user of the page | A piece of the encrypted file, as raw bytes, with a maximum of 4 MiB: `{received}`. A piece that does not start at `received` gives `409 upload_offset` with the correct position, as for [large files](large-files.md). The page is readable after its last piece |
| `POST /snapshots/{id}/update` | the user of the page | `{size_bytes}`. Returns a `SnapshotInfo` with a different `id`, only for the pieces. After the last piece, the page has the new content. `404` if the page is not complete, and the errors of `POST /snapshots` |
| `PUT /snapshots/{id}/share` | the user of the page | Replaces `{key, title, path, vault_id}`, for example after a rename. The vault must belong to the user |
| `DELETE /snapshots/{id}` | the user of the page | Delete it immediately |
| `GET /me` | all users | Also `snapshots`, the complete pages of the user with their `share`, and `max_snapshot_bytes` and `snapshot_quota_bytes` in `limits` |
| `GET /admin/snapshots`, `DELETE /admin/snapshots/{id}` | admin | `{pages, usage}`: all the pages with their user, size and dates, never the content, and the bytes of each user that count in the quota. Delete one |
| `GET /s/{id}` | all clients, no session | The viewer page. `410` with the same page if there is no complete page with this id, if its time ended, or if its file is not there with its full size. The script then shows the message. `/s/{id}/` goes to `/s/{id}` with `301`, because some apps add a slash to the end of a link |
| `GET /s/{id}/data` | all clients, no session | The encrypted file. `410` as above |

- **Limits.** One page can have `VAULT_COLLAB_MAX_PAGE_MB` (50 MiB by default). The pages of one
  user together, also the unfinished ones, can have `VAULT_COLLAB_PAGE_QUOTA_MB` (500 MiB by
  default). `0` turns off web pages. A user can have 2 uploads of pages at the same time, and all
  users together 8. The routes without a session permit 60 requests in one minute for each client
  address. One view is two requests. Their downloads have their own limit: 6 at the same time for
  each client address, and 12 for all addresses together. Thus readers cannot block the downloads of
  the users ([File transfers](security.md)). A download never sends more bytes than its
  `content-length`, also if the file changes.
- **Deletion.** Every 10 minutes, and when the service starts, it deletes the pages whose time
  ended, the unfinished pages that got no piece for 1 hour, the files without a row (for
  example of a deleted account), and the rows with bytes but without a file. If it cannot remove a
  file, it continues with the others and logs the error. A delete of the user or of the admin
  removes the row first. Thus the page is gone also if its file stays until the next sweep.
- **Updates.** An update is a row with the id of its page in `replaces`. The page keeps its old file
  until the last piece of the update is here. Then the service changes the row and renames the file
  in one step. Thus a reader gets the full old file or the full new file. A new update stops the
  update of the same page that is in progress. In the quota, an update counts in place of the old
  file. If the answer to the last piece is lost, the device asks again and gets the end of the file
  as the position.
- **Pieces** go to their position in the file, not to its end. Thus the bytes of a piece that failed
  and that stayed in the file do not change the next piece.
- **Backups** do not contain the pages. A restored database thus has rows without files, and the
  next sweep deletes them. The user can make a page again.
- The audit log records `page.created`, `page.updated` and `page.deleted`.
- The admin page has the page **Web pages**. It shows the two limits, the part of the quota that
  each user uses, and all the pages with the user, the size, the dates and **Delete**.

## The viewer page

`viewer-page.ts` and `viewer/main.ts`. esbuild bundles the script when the service starts, as for
the admin page.

- It is the same for all pages. Its script reads the key after `#`, gets the file, decrypts it, and
  shows it. It shows a message in German or English, after the language of the browser, if the
  link has no key, if the key is incorrect, if the page was deleted, or if the browser has no
  `DecompressionStream` (for example Safari before 16.4).
- **Plain HTTP.** On a service in the local network without HTTPS, the browser has no WebCrypto.
  Then the script decrypts with AES-GCM of `@noble/ciphers`. The plugin seals with WebCrypto in all
  cases, because Obsidian has it.
- **The content goes into an `<iframe sandbox>` as a `blob:` URL, without `allow-scripts`,
  `allow-same-origin` and `allow-forms`.** Not `srcdoc`: in a `srcdoc` frame, an anchor link, for
  example to a footnote, goes to the address of the viewer, and the frame loads the viewer again.
  The service does not examine the content. Thus the viewer must also be safe if the user
  who made the page has bad intentions. In the frame, the content cannot run code on the domain of
  the service, cannot read its storage, and cannot send a form, for example a false login page.
  External links need `allow-popups` and `allow-popups-to-escape-sandbox`, and `target="_blank"`.
- **Headers:** a CSP with `default-src 'none'`, only the script of the page by its hash,
  `style-src 'unsafe-inline'`, `img-src data:`, `font-src data:`, `connect-src 'self'`,
  `frame-src blob:`, `base-uri 'none'` and `form-action 'none'`. The `blob:` document gets this
  CSP. Thus the content loads nothing from other hosts, also no tracking pictures, and a link that
  opens in the frame is blocked. The page needs `'unsafe-inline'` for its `<style>` and its `style`
  attributes. Without scripts, this does not permit an attack. Also `Referrer-Policy: no-referrer`,
  `X-Robots-Tag: noindex, nofollow`, `X-Content-Type-Options: nosniff` and `Cache-Control:
  no-store`.

## Tests

- `shared/test/snapshot.test.ts`: the file format. Each changed byte, an incorrect key, and
  encrypted content that is not gzip give an error. Without WebCrypto, the fallback decrypts.
- `service/test/viewer-decrypt.test.ts`: `@noble/ciphers` opens a page that WebCrypto sealed, and
  refuses an incorrect key and each changed byte.
- `service/test/web-pages.test.ts`: the routes, the pieces, the limits, the deletion by the user,
  the admin and the sweep, the update also while persons read the page, the key that only its user
  gets, the headers and the sandbox of the viewer page, and the rate limit. Also hostile clients and
  odd timing, through HTTP: addresses that are not valid, files that are missing, that are a folder,
  or that become longer or shorter during a download, clients that go away or stop reading, pieces
  that are cut off, that stall or that are not valid, two devices that send the same piece, a delete
  during an upload, a sweep that cannot remove a file, and many views, deletes and sweeps at the
  same time. The service must give no `5xx`, keep no file open, and free all download slots.
- `plugin/test/web-page.test.ts` (jsdom): the removal of unsafe parts, the unfolded callouts, the
  blocks, the document and its navigation, the renames, and the keys that only one device has.
  `plugin/test/web-pages.test.ts`: the upload and the update in pieces through the service, and the
  upload after a lost answer. `plugin/test/web-page-commands.test.ts`: why an update is not
  possible, the renames without a connection, and a key that only one device has.
- **A hostile page in Chrome.** A page with a `<script>`, an event attribute, an external picture,
  CSS with external addresses, a stylesheet link, a frame, an object, a meta refresh and a form. A
  local server recorded all requests. In the viewer, no script ran, the meta refresh did not run,
  and the server got no request. A click on **Log in** sent nothing. A link that opens in the frame
  was blocked. A link with `target="_blank"` opened in a new tab. An anchor link scrolled in the
  frame and did not load the viewer again.
- **In Obsidian**, the steps W1 to W5 in [the end-to-end test](../obsidian-test.md#web-pages).
- **A large folder, a font and the output of a plugin**, in Obsidian on the Mac and in Chrome. A
  folder of 200 notes with properties, callouts, tables, math and code took approximately 24
  seconds to render, encrypt and upload. The document had 2.5 MiB, and the encrypted file 0.5 MiB.
  The page opened in less than 3 seconds, and the list of notes operated for the last note. A CSS
  snippet with its own font as a `data:` URL, as themes have it, gave the same font in the page. A
  test plugin that fills a code block 0.7 seconds after the renderer, as Dataview does, had its
  output in the page. With the width of a phone, the list of notes is above the note.
- **Themes and plugins**, in Obsidian on the Mac and in Chrome: the default theme and Minimal, a
  snippet that loads a web font with `@import` from a different host, and Dataview with a table
  and an inline query. The page looked as the reading view, with the colors of the callouts, the
  fonts, the output of Dataview and the math. It contained no rule of `app.css`.
- **Plain HTTP**, in Chrome at the address of the computer in the local network: the page opened
  without WebCrypto, and an incorrect key gave the message. On `localhost`, the page opened with
  WebCrypto.
- **Not yet tested:** Obsidian on the phone and the iPad, Safari, and Firefox.

## Decided against

| Alternative | Reason against it |
| --- | --- |
| The service renders the notes from its working copy | The page does not look as in Obsidian of the user |
| A snapshot that changes with the notes | The user wants to send a fixed state |
| The key or a token in the path of the link | Access logs and the `Referer` then contain it |
| Scripts in the snapshot | The content then runs code on the domain of the service |
| One request for the full file | On phones and tablets, `requestUrl` uses all the memory if one request contains a large file |
| The keys only on the device that made the page | The other devices of the user cannot copy the link or update the page |
| Keys that the service cannot read, encrypted for each device | A new device must wait until a different device is on, and a lost last device loses all the links. The operator can read the connected vaults in any case |
| The keys in a file that syncs | The plugin's own files never sync, and a file in the vault goes to the Git repo and to the recipients of a shared folder |
| The titles in the list of the admin | A title can tell what the notes contain |
| The rules of the CSS of Obsidian in the page | The CSS belongs to Obsidian, and a page is public for each person with the link. Our base CSS with the variables of the vault looks almost the same |
