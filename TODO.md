# TODO

The prioritized backlog. An item holds the decision, the sizing and a link to the
mechanism; the design is in [docs/design.md](docs/design.md). A finished item is deleted,
not checked off, and anything in it that still matters moves into the design doc or the
README.

**Contents**

- [Order of work](#order-of-work)
- [P1 — Correctness](#p1--correctness)
- [P3 — Deployment](#p3--deployment)
- [Housekeeping](#housekeeping)
- [Live co-editing (after v1)](#live-co-editing-after-v1)
- [Parked](#parked)

**Priorities.** P0 holds what stops the end-to-end test in Obsidian. P1 holds behaviour
that is wrong today, P2 what the design doc describes but the code does not have yet, and
P3 milestone 7. [Housekeeping](#housekeeping) is the repo itself. [Parked](#parked) holds the
design's open questions and the work after v1. P0 and P2 are empty, and their headings come
back with their next item.

**Sizing.** `S` is hours, `M` is about a day, and `L` spans several sessions. A leading `!`
marks work whose mistake loses or overwrites notes, or leaks a credential, in a way that
is hard to see or hard to undo. `!` is about blast radius, not difficulty.

---

## Order of work

[P1](#p1--correctness) comes first, and the [Housekeeping](#housekeeping) items can go in at
any time. The rest of v1 needs the owner: accounts, devices, or the selfhosted repo.

1. [Test against GitHub](#p3--deployment): a throwaway repo, a deploy key and a
   fine-grained token.
2. [The `vault_colab` role](#p3--deployment) in the selfhosted repo, once it is
   decided where the image is built and stored.
3. [Test on Obsidian mobile](#p3--deployment), iOS and Android.
4. [Live co-editing](#live-co-editing-after-v1), after v1, starting with its two spikes.

---

## P1 — Correctness

- [ ] `S` **Merge `.base` files as YAML, not JSON.** Obsidian writes Bases as YAML, but
      `mergeText` lists `.base` with the JSON files and checks the merged result with
      `JSON.parse`. That always fails, so every concurrent edit of a base ends in a conflict
      copy, even two edits lines apart; nothing is lost. Check the result with Obsidian's
      `parseYaml` instead, handed to the engine, which stays free of Obsidian imports.
      **Check:** two edits of one base on separate lines merge; a merge that breaks the YAML
      ends in a conflict copy.

## P3 — Deployment

Milestone 7 of the design doc. The deploy itself is run by the owner from the selfhosted
repo.

- [ ] `!M` **The `vault_colab` role in the selfhosted repo.** Compose stack under
      `/srv/vault_colab`, a Caddy site and a DNS record for
      its public name (ruled on 2026-11-21), `mem_limit`, the
      uptime probe of `/healthz`, and the vaulted `vault_colab_master_key` and
      `vault_colab_admin_password`. `VAULT_COLAB_ALLOW_LOCAL_REMOTES` must not be set in
      production: it lets any user read any path on the host as a repo; `VAULT_COLAB_TRUST_PROXY=1`
      must be, so the login limit sees each client's address instead of Caddy's. restic backs up
      the snapshot `backup/vault-colab.sqlite`, never the live database file, and the
      master key has to be recoverable from the vault, not only from the host: losing it
      makes every stored credential unreadable.

- [ ] `M` **Test against GitHub.** SSH deploy keys are proven against Gitea only, and HTTPS
      tokens against nothing. The second host is GitHub (ruled on 2026-11-21): a deploy key
      with write access, and a fine-grained token limited to the one repo.

- [ ] `M` **Test on Obsidian mobile, iOS and Android.** `requestUrl`, the DataAdapter on
      both, and base64 encoding of large files without `Buffer`. The plugin holds a file in
      memory whole while it hashes, encodes and sends it; try files at the maximum file size,
      25 MiB by default and more where `VAULT_COLAB_MAX_FILE_MB` raises it, on an older phone.

## Housekeeping

From a review on 2026-11-21 of the code that a library could replace. The rest stays
hand-written on purpose; the README's *Dependencies* note says why.

- [ ] `!S` **Limit request body sizes with Hono's `bodyLimit`.** The service parses a JSON
      body of any size before it checks the decoded content against `LIMITS`, so one
      authenticated client can make it buffer as much as it sends. `hono/body-limit` ships
      with Hono. For `POST /mounts/{id}/commit` the limit follows `VAULT_COLAB_MAX_FILE_MB`: the
      larger of 20 MB and the maximum file size, as base64 plus room for the JSON; 64 KB for
      every other route; answered with `413`. **Check:** a body above the limit is refused
      before it is read in full, and the largest valid commit still passes.

- [ ] `S` **Use Hono's `logger` and `secureHeaders`.** The service writes no access log, so
      the container log shows nothing about requests; `hono/logger` adds one line per request
      (method, path, status, time; never bodies or the `Authorization` header). The admin
      page's hand-written security headers become `hono/secure-headers` with the same policy.
      **Check:** the admin page tests still pass unchanged, and `docker logs` shows requests.

- [ ] `S` **Native base64 and hex in the plugin.** `toBase64` builds a string with
      `String.fromCharCode` in 32 KB chunks, and `gitBlobSha` formats hex by hand.
      `Uint8Array.prototype.toBase64()` and `toHex()` do both natively in Obsidian 1.15's
      Chrome 150, Safari 18.2 and Android WebView 140; keep the current code as the fallback
      when they are missing. Mostly helps encoding large files on phones.
      **Check:** the sync tests pass with the native path and with it removed.

## Live co-editing (after v1)

The mechanism and its decisions (ruled on 2026-11-21) are in
[docs/design.md](docs/design.md#live-co-editing-after-v1): Hocuspocus, commits after a pause
with co-authors, cursors with names, every Markdown note in any mount, and desktop and
mobile together. Two spikes test the riskiest parts before anything is built on them.
Libraries, as of 2026-11-21: `yjs` 13.6, `y-codemirror.next` 0.3, `@hocuspocus/server` and
`@hocuspocus/provider` 4.9, which uses `crossws` for its WebSockets.

**Spikes**

- [ ] `S` **Spike: Hocuspocus next to Hono on one port.** `@hono/node-ws` wants
      `@hono/node-server` 1.x and the service runs 2.x, so attach Hocuspocus 4 through
      `crossws`'s Node adapter to the server that `serve()` returns. **Check:** a Node test
      client syncs a Yjs document through `/live` while the JSON API answers on the same
      port, in the container too.

- [ ] `M` **Spike: `yCollab` in Obsidian's editor.** Register the binding with
      `registerEditorExtension` in a `Compartment` per `EditorView`, rebind when Obsidian
      reuses a view for another file, replace Obsidian's history with Yjs's `UndoManager` in
      live notes, and make a read-only note not editable, on desktop and in Obsidian mobile.
      **Check:** in the dev vaults, Alice and Bob type in one note and see each other's text
      and cursors, and undo only undoes one's own edits; the same with Bob on a phone.

**Service**

- [ ] `!M` **Live documents and their access rules.** `POST /mounts/{id}/live` with the
      path check, Markdown only, answering the opaque document id (HMAC of repo id and repo
      path under a key derived from the master key). WebSocket authentication with the
      session token in the first message, documents limited to the ids issued to that user,
      read-only connections for read-only shares. **Check:** API tests: a recipient and the
      owner get the same id for one file; another user, another path, a stale or ended
      session, and writes over a read-only connection are all refused.

- [ ] `!M` **Load from Git and commit back.** Build a document from the blob at the head
      and note its base. Commit after a pause and when the last editor leaves, through the
      existing commit path with the base as the expected sha, the author and
      `Co-authored-by:` trailers as decided. On a conflict, apply the change from base to the
      new blob into the document as a text diff, and commit again. Commit open documents on
      SIGTERM. **Check:** two test clients edit one note: one commit with both people, and a
      push from outside in between appears in the document with nothing lost.

- [ ] `!S` **Carry Git's changes into open documents.** After each fetch, a new blob for an
      open document is applied as above; a rename or delete closes the document and tells
      its editors. **Check:** a **Sync now** from a device that is not live shows up in the
      open note within one fetch.

- [ ] `!S` **Keep uncommitted edits across a crash.** Yjs updates in SQLite until committed,
      through Hocuspocus's database extension on `node:sqlite` (not its SQLite extension,
      which needs the native `better-sqlite3`). On load, apply them if their base is still
      the head's blob; otherwise keep their text as a conflict copy. **Check:** kill the
      service mid-edit; after a restart the edit is there, or in a conflict copy.

- [ ] `!S` **Act on open connections.** Stopping a share, making it read-only, removing an
      owner, disabling an account and ending a session close the affected connections or
      turn them read-only at once. **Check:** an API test per case against a connected client.

- [ ] `S` **Limits for live documents.** Documents per connection, connections per user,
      messages per second and a size cap for one document, in the spirit of the API's rate
      limits. **Check:** a client over each limit is refused or slowed, and others are not.

**Plugin**

- [ ] `M` **Live editing of open notes.** Connect when a Markdown note in a mount opens in
      an editor, over one WebSocket for all documents; disconnect when it closes; reconnect
      after sleep or a lost network. Show in the note's status who else is in it.
      **Check:** in the dev vaults, a note shared between Alice and Bob is live in both
      windows, and keeps working after the service restarts.

- [ ] `!M` **Bring offline edits into the live document.** On connecting, apply the diff
      from the sync base to the local file to the document, as local edits; never replace
      either side wholesale. **Check:** Bob edits offline while Alice edits live; when Bob
      reconnects both edits are in the note, on both devices and in Git.

- [ ] `!S` **Keep Sync now off live notes.** The engine leaves paths with a live session
      alone and records their base once the service has committed them. **Check:** a note
      edited live and then synced makes no conflict copy and no second commit.

- [ ] `S` **Presence and read-only shares.** Cursors and selections with usernames, one
      colour per person, from Yjs awareness and never stored; read-only shares see the live
      text in an editor that cannot be edited.

- [ ] `M` **Live editing on mobile.** Reconnecting after the app was in the background or
      the network changed, catching up on what happened meanwhile, and typing and cursors
      on iOS and Android. Live editing ships only once this works. **Check:** on a phone and
      a tablet, edit a note live with a desktop, put the app in the background, edit on the
      desktop, come back: the phone catches up and nothing is lost.

**Tests, docs and deployment**

- [ ] `M` **Tests and walkthrough steps.** Service tests with in-process Hocuspocus clients;
      plugin tests of the binding in a headless CodeMirror view; README walkthrough steps
      for live editing, run in Obsidian as for v1. The design doc's section drops "not built
      yet", and live co-editing leaves the non-goals.

- [ ] `S` **WebSockets on the server.** Caddy proxies them already; check the idle timeout and
      memory under `mem_limit`, in the role in the selfhosted repo (owner).

- [ ] `S` **Name the file-type limits in the design doc.** Every file syncs as bytes, but
      three limits are written down nowhere: text files that are not UTF-8 (an old UTF-16
      CSV, say) are never merged and end in a conflict copy; symlinks and submodules in a repo
      are left out of the service's tree listing, so they never reach a device (what the
      plugin does with a symlink in a vault is untested); new files are committed without the
      executable bit, while existing ones keep their mode. Add them to *Rules for edge cases*.

## Parked

The design doc's [open questions](docs/design.md#open-questions) and the work it puts
after v1.

- **Git LFS, after v1** (ruled on 2026-11-21). Open: whether the service fetches and pushes
  LFS objects through its clones, and which hosts it must support. Files over the maximum
  file size (`VAULT_COLAB_MAX_FILE_MB`, 25 MiB by default) are skipped until then.
- **Canvas merges by card, after v1.** A canvas merges line by line today, which works when
  two people change cards that are not next to each other. When both add a card, both
  change the line before it (its trailing comma), and the result is a conflict copy. A
  three-way merge of the `nodes` and `edges` arrays by `id` would merge both. Open: worth it,
  or are canvas conflicts rare enough.
- **Live editing of canvases and bases.** Live co-editing covers Markdown only (ruled on
  2026-11-21). A canvas needs a structured document, a Yjs map per card, not text; a base is
  YAML text, but a half-typed base breaks its view. Open: whether either is wanted.
- **Large files without holding them in memory.** A commit carries files as base64 in JSON,
  so the service holds each one in memory a few times over, and the container needs about
  four times the maximum file size. Streaming uploads, for example one raw request per large
  file, would lift that, together with Git LFS.
- **Login through an identity provider (OIDC).** Planned for after v1.
- **Automatic sync, after v1, as a setting** (ruled on 2026-11-21): for example a sync after
  a minute without typing, and one at startup. v1 syncs only on **Sync now**.
