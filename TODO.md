# TODO

The prioritized backlog. An item holds the decision, the sizing and a link to the
mechanism; the design is in [docs/design.md](docs/design.md). A finished item is deleted,
not checked off, and anything in it that still matters moves into the design doc or the
README.

**Contents**

- [Order of work](#order-of-work)
- [P1 — Working copy and Save](#p1--working-copy-and-save)
- [P2 — Hardening and polish](#p2--hardening-and-polish)
- [P3 — Deployment](#p3--deployment)
- [Live co-editing (after v1)](#live-co-editing-after-v1)
- [Federation (after v1)](#federation-after-v1)
- [Settings (suggestions)](#settings-suggestions)
- [Parked](#parked)

**Priorities.** P0 holds what stops the end-to-end test in Obsidian. P1 holds behaviour
that is wrong today, P2 what the design doc describes but the code does not have yet, P3
milestone 7, and Housekeeping the repo itself. [Parked](#parked) holds the design's open
questions and the work after v1. P0 and Housekeeping are empty, and their headings come
back with their next item.

**Sizing.** `S` is hours, `M` is about a day, and `L` spans several sessions. A leading `!`
marks work whose mistake loses or overwrites notes, or leaks a credential, in a way that
is hard to see or hard to undo. `!` is about blast radius, not difficulty.

---

## Order of work

Automatic sync with Save as the commit works on fiddler, deployed through the
`vault_colab` role, with desktop Obsidian and a phone on one account (2026-12-09). First
what is left of [P1](#p1--working-copy-and-save): a new URL or branch that drops unsaved
changes, and the role's README. Then
[P2](#p2--hardening-and-polish), what is left from the end-to-end test and security review
of 2026-11-22, and from the security review of 2026-12-09. What is left of v1 after that
needs the owner: accounts, devices, or the selfhosted repo.

1. [Test against GitHub](#p3--deployment): a throwaway repo, a deploy key and a
   fine-grained token.
2. [Test on Obsidian mobile](#p3--deployment) on iOS, together with
   [live editing on mobile](#live-co-editing-after-v1); Android works.
3. [The service's memory](#live-co-editing-after-v1) under its limit on fiddler.

---

## P1 — Working copy and Save

Devices sync by themselves against a working copy on the service, and a commit happens
only when someone saves (ruled on 2026-12-08). The mechanism is in
[docs/design.md](docs/design.md#working-copy-and-save). Checked on fiddler on 2026-12-09
with plugin 0.3.1, desktop Obsidian and a phone: each **Save** made one commit on the
branch, and the working copy's backup ref reached the repo's host.

- [ ] `S` **Tell the `vault_colab` role about the working copy** (selfhosted repo, owner).
      Its README, and the fiddler table in `docs/backup-layout.md`, call `data/clones/` a
      cache that needs no copy: it now holds unsaved changes, whose backup is
      `refs/vault-colab/work` on each repo's host, pushed within 5 minutes. The nightly
      save runs at 3:00 in the container's time zone. The role sets no `TZ`, so on fiddler
      that is 3:00 UTC, 4:00 in Berlin in winter.

- [ ] `!S` **A new URL or branch for a repo drops its unsaved changes.** `PATCH /repos/:id`
      removes the clone at once, so `verify` never finds the old clone it is written to
      carry the working copy over from (design doc: "Repo moves to another host"). What
      comes back is only the backup on the host. With a new branch on the same host that
      backup loses at most the last 5 minutes. On a new host it is missing, unless the
      history was moved with `refs/vault-colab/*`, and every unsaved change is gone.
      Reproduced on 2026-12-09, both ways. Fix: leave the clone in place on `PATCH`, for
      `verify` to move aside and carry over as it already does, or refuse the change while
      anything is unsaved, as `DELETE /repos/:id` does. **Check:** a test that changes the
      URL to a mirror without the backup ref, with a file unsaved, and still finds it after
      `verify`.

## P2 — Hardening and polish

- [ ] `S` **A password change leaves the other sessions valid.** `PATCH /me` with a new
      password should end every other session of the account, as changing a password after a
      lost device is meant to.

- [ ] `S` **The plugin accepts `http://` service URLs.** Password and token then travel in
      clear. Refuse plain HTTP except for `localhost` and `127.0.0.1`, or warn in the **Log
      in** dialog. fiddler is reached over plain HTTP on the LAN by choice (the role's
      README, Access), so refusing would lock its devices out: warn, or allow private
      addresses.

- [ ] `S` **A repo URL makes the service connect anywhere.** An owner can point
      `ssh-keyscan` and `git` at any host and port the service reaches, including internal
      ones, and reads up to 500 characters of the error back in `state_detail`. Accounts are
      invite-only, so this is low; options are to shorten the error text an owner sees, or to
      refuse private addresses unless `VAULT_COLAB_ALLOW_LOCAL_REMOTES` is set.

- [ ] `S` **An SSH repo URL can pass options to `ssh-keyscan`.** `parseSshTarget` in
      `git/ssh.ts` accepts a host that starts with `-`, and `scanHostKeys` hands it to
      `ssh-keyscan` as an option. With the URL `-fpackage.json:x`, any logged-in user makes
      `POST /repos/:id/verify` read that file as a host list: each line comes back in the
      502's message, up to 500 characters, and is looked up in DNS. Only files in the
      service's working directory with no `/` in their name are reachable; in the image that
      is `/app/packages/service`, so `package.json` and nothing secret. Found in the security
      review of 2026-12-09. Fix: refuse a host that starts with `-` in `parseSshTarget` (git
      refuses those too), and pass `--` before the host to `ssh-keyscan`. **Check:** a test
      that `POST /repos` with `-fpackage.json:x` answers 400.

- [ ] `S` **`PATCH /repos/:id` takes any URL for a repo without credentials.** The URL checks
      cover `ssh` and `https` only, so a repo of `auth_kind: 'none'` can be pointed at any
      local path, another repo's clone under `data/clones/` included. Such repos exist only
      where `VAULT_COLAB_ALLOW_LOCAL_REMOTES` was set when they were created, so production
      has none. Fix: refuse a new URL for a `none` repo unless the setting is on now.

- [ ] `S` **WebSockets that never log in cost nothing to open.** `/live` and `/events` close a
      socket that has not sent its token after 10 seconds, but anyone may open as many as
      they like until then: the per-user socket limits apply only after login. Fix: a limit
      per client address on sockets not yet logged in (worked out as `clientAddress` in
      `app.ts` does, so `VAULT_COLAB_TRUST_PROXY` counts), or a connection limit in a proxy in front of it;
      fiddler has none.

- [ ] `!S` **A force push deletes, on every device, what it dropped.** When the branch's new
      history no longer contains the head the service last saw (rebase, amend,
      `reset --hard`), the service takes it as it is and only notes it in the repo's
      `state_detail` (design doc: "History rewritten (force push)"). Devices see the
      difference as remote changes, so every file the rewrite dropped is deleted on every
      device, with nothing on screen but the note. Recovery is by hand: the old commit, whose
      first 12 characters the note names, from the pusher's `git reflog`, or from the
      service's clone until git prunes it, pushed back or merged in. Open: pause syncs and
      Saves until an owner takes the new history, as `verify` already does for a moved repo
      (`history_mismatch`, `accept_history`), or keep taking it and name the dropped files in
      the owners' plugin.

- [ ] `S` **Tell owners what a commit from another Git client does.** Allowed and built for
      (design doc: "When the branch moves"), but written down nowhere a user reads. For the
      README, or a page for users: the service sees the commit at its next fetch (at most a
      minute, 15 seconds with a live note open, always before a Save) and moves the working
      copy onto it. Unsaved changes stay: edits to other lines of a `.md` or `.txt` merge; the
      same lines, or a file that is not text, leave the commit's version at the path and the
      unsaved one as a conflict copy next to it, to merge by hand, delete and Save; an
      unsaved edit wins over the commit's delete, and the commit's edit over an unsaved
      delete. Open live notes take the commit in live, and the next Save commits on top of
      it, never forced. What goes wrong, and the way out of each: a force push (above); a
      branch deleted or renamed on the host, where devices keep syncing but every Save
      answers `409 branch_missing` until the branch is pushed back, and a new branch set in
      the service drops unsaved changes until [P1](#p1--working-copy-and-save)'s fix; a shared
      folder moved, which pauses the share until the folder is back or the owner shares the
      new path; a file over the maximum file size, which stays in Git and is skipped by
      devices; and the same file edited in Obsidian and in Git within a minute, which may
      leave a conflict copy. While at it: the design doc's row "Branch deleted on the host"
      still says tree reads answer `409 branch_missing`, from before the working copy;
      since then devices sync on against it and only saves wait.

---

## P3 — Deployment

Milestone 7 of the design doc. The deploy itself is run by the owner from the selfhosted
repo.

- [ ] `S` **An uptime probe of `/healthz` on fiddler** (selfhosted repo, owner). The role is
      deployed, but nothing watches the service: the image's own `HEALTHCHECK` shows only
      in `docker ps`, and the uptime monitor probes public HTTPS sites, while the service
      is reached on the LAN only.

- [ ] `M` **Test against GitHub.** SSH deploy keys are proven against Gitea only, in the
      tests. HTTPS tokens are proven against git's own smart HTTP server with basic auth,
      in the tests, and against Gitea on fiddler on 2026-12-09: saves, and the working
      copy's backup ref. The second host is GitHub (ruled on 2026-11-21): a deploy key
      with write access, and a fine-grained token limited to the one repo.

- [ ] `M` **Test on Obsidian mobile, iOS.** Android works against fiddler (2026-12-09):
      sync, deleting files and creating them from links, and a 4 MB picture, through
      `requestUrl`, the DataAdapter and the WebView's own `Uint8Array.toBase64()` and
      `toHex()`. Left: the same on iOS, where they are untried in Safari's WebView. The
      plugin holds a file in memory whole while it hashes, encodes and sends it; try files
      at the maximum file size, 25 MiB by default and more where `VAULT_COLAB_MAX_FILE_MB`
      raises it, on an older phone of each kind.

## Live co-editing (after v1)

The mechanism and its decisions (ruled on 2026-11-21) are in
[docs/design.md](docs/design.md#live-co-editing-after-v1): Hocuspocus, commits after a pause
with co-authors, cursors with names, every Markdown note in any mount, and desktop and
mobile together. Built and checked on desktop, and deployed on fiddler; what is left is
mobile, and the service's memory there.
Libraries, as of 2026-11-21: `yjs` 13.6, `y-codemirror.next` 0.3, `@hocuspocus/server` and
`@hocuspocus/provider` 4.9, which uses `crossws` for its WebSockets.

**Plugin**

- [ ] `M` **Live editing on mobile.** The code is in, and passes in desktop Obsidian with
      mobile emulation: typing, the header icon that stands in for the status bar, the
      toolbar **Undo** taking back only one's own edits, read-only, and a fresh connection
      after the network or the app comes back. What only a device shows: WebSockets in iOS's
      and Android's WebViews, the app suspended in the background for real, typing with an
      on-screen keyboard, and cursors on a small screen. Live editing ships only once this
      works. **Check:** on a phone and a tablet, edit a note live with a desktop, put the app
      in the background, edit on the desktop, come back: the phone catches up and nothing is
      lost. Passed on an Android phone against fiddler on 2026-12-09, together with editing
      offline and coming back online, and editing in the background after the connection
      dropped. Left: iOS, and a tablet.

**Tests, docs and deployment**

- [ ] `S` **The service's memory on fiddler.** `/live` and `/events` work there, straight to
      the port with no proxy (2026-12-09). Left is the memory under
      the role's 256 MiB limit, which fiddler enforces: after the federation walkthrough
      with live editing, on this Mac, each container's Node process held 225 to 248 MiB,
      nearly all of it outside the JavaScript heap (about 20 MiB after a GC). On fiddler
      it held 70 MiB 80 minutes after a start, with 45 opens of live notes in
      between, and no restart. Watch it over a few days of use (`docker stats`, restarts,
      `OOMKilled`), and raise the limit in the role if it climbs.

## Federation (after v1)

Each person runs their own service, and the services, once peered, let their users share
folders with each other: a user logs in at her own service only, and content and access
stay with the service that owns the repo. Every user is listed to peers, and a service is
known by a name its admin sets, not a domain (ruled on 2026-12-08). The mechanism is in
[docs/design.md](docs/design.md#federation-between-services-proposal), and the steps to
build it, against the code, in [docs/federation-plan.md](docs/federation-plan.md). All ten
steps are built, released with plugin 0.3.1, and tested with two services in one process;
the README walks through it with two services on this Mac.

- [ ] `M` **Federation between machines.** Walked through in desktop Obsidian on this Mac
      on 2026-12-09, F1 to F6 of the README, against two services and against two
      containers: sharing to `bob@bobs-server`, adding it, live editing both ways, an image
      by itself, Save with Bob as author, read-only, stopping, and ending the peering in the
      admin page. Left: two machines such as fiddler and this Mac, over the LAN and over
      HTTPS, and Obsidian mobile with a folder from a peer.

## Settings (suggestions)

Settings worth adding, suggested on 2026-12-08 and not decided. Today the plugin has
**Automatic sync**, **Live editing**, **Ignored files** and the device name; the service
has its environment variables. Marked ★: the most useful for the least work.

**In the plugin, per device** (`data.json`, the settings tab)

- [ ] `S` ★ **Pause automatic sync**: a command and a status-bar click, for an hour or until
      turned on again; for a phone on a bad connection or a big reorganisation of files.
- [ ] `S` ★ **A message for Save**: an optional field when saving, which becomes the
      commit's subject instead of `<name>: saved N files via Vault Colab`. Service: an
      optional `message` on `POST /mounts/{id}/save`.
- [ ] `S` **Delay before sending local changes**: 2 seconds now; longer for someone who
      writes attachments in bursts, or on a metered phone.
- [ ] `S` **Largest file this device syncs**, below the service's maximum: a phone that skips
      videos and big PDFs, which sync between desktops only. Skipped files are named, as files
      over the service's limit are today.
- [ ] `S` **Reload after settings or plugins changed elsewhere**: ask (today), reload at once,
      or never; asking is a modal that interrupts typing when automatic sync pulls `.obsidian/`.
- [ ] `S` **Notices**: all, problems only (automatic sync today), or none; with the status
      bar showing the last sync and the unsaved count either way.
- [ ] `S` **Others' names at their cursors**: on hover (today), always, or never; always helps
      on a phone, which has no hover.
- [ ] `M` **Conflict copies in one folder**, such as `Conflicts/`, instead of next to the file.

**On the service, per repo** (owners, in **Manage this vault's repo**)

- [ ] `S` ★ **When unsaved changes are saved by themselves**: at night (today), after a time
      without changes such as two hours, or never. Service-wide today
      (`VAULT_COLAB_AUTOSAVE_HOUR`).
- [ ] `M` ★ **An ignore list for the whole repo**, beside each device's: paths the service
      never takes into the working copy from anyone, such as `.obsidian/workspace*.json`
      or `.trash/`, so every device and every recipient leaves them out.
- [ ] `S` **Who may save**: anyone who can edit (today), or owners only, with recipients'
      changes waiting in the working copy for an owner's save.
- [ ] `S` **Commit message template** for saves, with the saver, the file count and the date.

**On the service, per share** (owners, in **Manage shares**)

- [ ] `S` **An end date**: the share stops by itself then, for a trip or a project.
- [ ] `S` **Live editing on or off** for the recipient, for a folder meant to be read and
      synced but not typed in together.

**On the service, for the admin** (environment variables today; maybe the admin page)

- [ ] `S` **Session lifetime and invite validity**: 90 and 7 days, fixed today.
- [ ] `M` **A storage quota per user or repo**, on top of the size alert, which only warns.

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
