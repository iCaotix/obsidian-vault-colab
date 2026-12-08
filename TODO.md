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

First [P1](#p1--working-copy-and-save), automatic sync with Save as the commit, from the
test on fiddler of 2026-12-08: built, and to be checked in Obsidian. Then [P2](#p2--hardening-and-polish), what is left from the end-to-end test
and security review of 2026-11-22. What is left of v1 after that needs the owner: accounts,
devices, or the selfhosted repo.

1. [Test against GitHub](#p3--deployment): a throwaway repo, a deploy key and a
   fine-grained token.
2. [The `vault_colab` role](#p3--deployment) in the selfhosted repo, once it is
   decided where the image is built and stored.
3. [Test on Obsidian mobile](#p3--deployment), iOS and Android, together with
   [live editing on mobile](#live-co-editing-after-v1).
4. [WebSockets on the server](#live-co-editing-after-v1), in the role.

---

## P1 — Working copy and Save

Devices sync by themselves against a working copy on the service, and a commit happens
only when someone saves (ruled on 2026-12-08). Built and tested against the service; the
mechanism is in [docs/design.md](docs/design.md#working-copy-and-save).

- [ ] `!M` **Check it in Obsidian, then on fiddler.** The walkthrough's steps 2, 6 to 7a and
      L2 in desktop Obsidian with the dev server, then with the plugin released and the
      service deployed. Watch for automatic syncs that run more often than they should
      (the sync's own writes coming back as change events), and for notices that repeat.
      **Check:** an image pasted into a live note appears on the other device within a few
      seconds (events), with nobody running a command, and one **Save** makes one commit.

- [ ] `S` **Tell the `vault_colab` role about the working copy** (selfhosted repo, owner).
      Its README calls `data/clones/` a cache: it now holds unsaved changes, whose backup
      is `refs/vault-colab/work` on each repo's host, pushed within 5 minutes. The nightly
      save runs at 3:00 in the container's time zone, UTC unless `TZ` is set.

## P2 — Hardening and polish

- [ ] `S` **A password change leaves the other sessions valid.** `PATCH /me` with a new
      password should end every other session of the account, as changing a password after a
      lost device is meant to.

- [ ] `S` **The plugin accepts `http://` service URLs.** Password and token then travel in
      clear. Refuse plain HTTP except for `localhost` and `127.0.0.1`, or warn in the **Log
      in** dialog.

- [ ] `S` **A repo URL makes the service connect anywhere.** An owner can point
      `ssh-keyscan` and `git` at any host and port the service reaches, including internal
      ones, and reads up to 500 characters of the error back in `state_detail`. Accounts are
      invite-only, so this is low; options are to shorten the error text an owner sees, or to
      refuse private addresses unless `VAULT_COLAB_ALLOW_LOCAL_REMOTES` is set.

---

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
      tokens only against git's own smart HTTP server with basic auth, in the tests. The
      second host is GitHub (ruled on 2026-11-21): a deploy key with write access, and a
      fine-grained token limited to the one repo.

- [ ] `M` **Test on Obsidian mobile, iOS and Android.** `requestUrl`, the DataAdapter on
      both, and base64 encoding of large files without `Buffer`, through the runtime's own
      `Uint8Array.toBase64()` and `toHex()`, which match the fallback in desktop Obsidian's
      Chrome 150 but are untried in Safari and Android's WebView. The plugin holds a file in
      memory whole while it hashes, encodes and sends it; try files at the maximum file size,
      25 MiB by default and more where `VAULT_COLAB_MAX_FILE_MB` raises it, on an older phone.

## Live co-editing (after v1)

The mechanism and its decisions (ruled on 2026-11-21) are in
[docs/design.md](docs/design.md#live-co-editing-after-v1): Hocuspocus, commits after a pause
with co-authors, cursors with names, every Markdown note in any mount, and desktop and
mobile together. Built and checked on desktop; what is left is mobile, and the deployment.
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
      lost.

**Tests, docs and deployment**

- [ ] `S` **WebSockets on the server.** `/live` and, since the events, `/events`, which every
      logged-in device keeps open. Caddy proxies them already; check the idle timeout and
      memory under `mem_limit`, in the role in the selfhosted repo (owner). Seen on
      2026-12-09: after the federation walkthrough with live editing, each container's
      Node process held 225 to 248 MiB under a 256 MiB limit, nearly all of it outside the
      JavaScript heap (about 20 MiB after a GC); idle it starts at about 120 MiB, on `main`
      as on `federation`, and plain sync requests do not raise it. 256 MiB is too tight.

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
