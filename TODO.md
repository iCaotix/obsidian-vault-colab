# TODO

The prioritized backlog. An item holds the decision, the sizing and a link to the
mechanism; the design is in [docs/design.md](docs/design.md). A finished item is deleted,
not checked off, and anything in it that still matters moves into the design doc or the
README.

**Contents**

- [Order of work](#order-of-work)
- [Features — Admin page](#features--admin-page)
- [P3 — Deployment](#p3--deployment)
- [Live co-editing](#live-co-editing)
- [Federation](#federation)
- [Parked](#parked)

**Priorities.** P0 holds what stops the end-to-end test in Obsidian. P1 holds behaviour
that is wrong today, P2 what the design doc describes but the code does not have yet, P3
milestone 7, Features new work that is decided, and Housekeeping the repo itself.
[Parked](#parked) holds the design's open questions and what may come later. There is no v1
milestone (dropped on 2026-12-09): live editing and federation are built and released, and
the backlog is one list in order of priority. P0, P1, P2 and Housekeeping are empty, and
their headings come back with their next item.

**Sizing.** `S` is hours, `M` is about a day, and `L` spans several sessions. A leading `!`
marks work whose mistake loses or overwrites notes, or leaks a credential, in a way that
is hard to see or hard to undo. `!` is about blast radius, not difficulty.

---

## Order of work

Automatic sync with Save as the commit works on fiddler, deployed through the `vault_colab`
role, with desktop Obsidian and a phone on one account (2026-12-09). P1, P2 and the features
are done (2026-12-09). What is left needs the owner: accounts, devices, or the selfhosted
repo.

1. [Publish plugin 0.4.1, deploy the service with it](#p3--deployment), and try on a phone
   what was built on 2026-12-09; desktop is tried.
2. [Test against GitHub](#p3--deployment): a throwaway repo, a deploy key and a
   fine-grained token.
3. [Test on Obsidian mobile](#p3--deployment) on iOS, together with
   [live editing on mobile](#live-co-editing); Android works.
4. [The service's memory](#live-co-editing) under its limit on fiddler.

Alongside, on the branch `admin-page-setup`: the [admin page](#features--admin-page), so
the admin sets people up without doing it for them in Obsidian (decided 2026-12-10), in
the order of its items.

---

## Features — Admin page

Today the admin page shows things and does little: invites, disabling accounts, ending
sessions, peers. Everything else a new person needs happens in their own Obsidian. These
items let the admin create the account, its vault and its repo, and hand over one link.
Sharing folders stays with the repo's owners in the plugin: the admin page creates no
shares (ruled on 2026-12-10). Each item is one commit, with its tests, the design doc and
the README brought up to date. Each schema change is a migration of its own, after version
11; the next release migrates through all of them.

- [ ] `M` `!` **Accounts and setup links.** The admin creates an account (username, author
      name and email, admin or not, optionally a first vault), and gets a **setup link**
      instead of choosing a password: `obsidian://vault-colab-setup?service=…&code=…`,
      shown with its QR code. The code is a one-time secret, 7 days like an invite, stored
      as a hash in a new table `setup_codes` (user, optional vault, creator, times), and
      traded at `POST /setup {code, device_name}` for a session, rate limited like
      `/login`. The plugin registers the `vault-colab-setup` link: it logs in and, when
      the link names a vault, takes that vault without asking. **Log in** gets a third
      way, *I have a setup link*, for pasting the link where it does not open Obsidian.
      An account created this way has no password (`password_hash` empty, which never
      verifies); each further device gets its own setup link. Per account: **Setup link**
      (another device) and **Reset login**, which ends every session here and at peers,
      clears the password and revokes open setup links before making a new one. A
      **welcome sheet** to print: the QR code, the link, BRAT and the plugin's repo, three
      steps. The QR code is made by the service with `qrcode-generator` (MIT, no
      dependencies) and drawn as SVG by the page under its content security policy; a test
      decodes it with `jsqr` (dev only). The admin page's own login takes a setup link
      too, so an admin made this way can get in and then set a password there.

- [ ] `M` **Health and status.** `GET /admin/status` and a **Status** section: schema
      version, Node, start time, memory (RSS and heap against the container's cgroup
      limit, when there is one), open live documents and sockets, event sockets, and the
      age and size of the last database snapshot. Per repo: state and its detail, last
      fetch, unsaved files, size against its alert step, how it saves by itself. The
      plugin sends its version in a header (`x-vault-colab-version`); each session keeps
      the last one seen (`sessions.client_version`), and the sessions table shows it, so
      a device on an old plugin is visible before a deploy that needs a new one.

- [ ] `M` **Audit log.** A table `audit_log` (time, actor, action, target, detail), kept for
      365 days, and an **Activity** section with older entries on request (`GET
      /admin/audit?before=`). Logged: logins and failed logins, setup links used,
      registrations, password changes, sessions ended; every admin action; vaults
      created, renamed, deleted and their repo set; repos connected, changed, verified,
      disconnected, and owners added and removed; shares offered, changed, stopped, left
      and added. Never a secret: no tokens, codes, passwords or note content. Built before
      the next item, so what the admin does to vaults and repos is recorded from the start.

- [ ] `L` `!` **Vaults and repos from the admin page.** Vaults: create one for any user,
      rename it, delete it while it has no mounts, and set or clear its repo. Repos: the
      admin connects a repo like any user (SSH deploy key shown to copy, or HTTPS
      username and token, never shown again), verifies it, changes URL or branch, rotates
      the key, adds and removes owners, and disconnects it, through the existing repo
      endpoints, so the admin is an owner like any other. Setting a user's vault repo
      makes that user a co-owner, and the page says what a co-owner can do, as the plugin
      does. A repo the admin does not own stays read-only in the page. The admin can then
      leave the repo, and the user owns it alone.

- [ ] `M` `!` **Accounts, the smaller work.** Edit an account: author name and email, admin
      or not, never the username (peers know users by it); the last active admin keeps
      the role. Delete an account: only a disabled, local one, never one's own, refused
      while it is the only owner of a repo, has shares it offered still open, or has
      folders from users of peers; it takes the account's vaults, ownerships and shares to
      it, and the audit log keeps its name. Invites get a label ("for Anna"); their
      lifetime stays 7 days, as session and invite lifetimes were dropped on 2026-12-09.
      The admin sets or changes their own password in the page; an account without a
      password sets one without the current one.

---

## P3 — Deployment

Milestone 7 of the design doc. The deploy itself is run by the owner from the selfhosted
repo, which holds the deployment and nothing else.

- [ ] `M` **Publish plugin 0.4.1, deploy the service with it, and try on a phone what was
      built on 2026-12-09.** Tagged `plugin-0.4.1` on 2026-12-10, 0.4.0 with the plugin in
      German when Obsidian is; that makes a draft release on GitHub, publish it for BRAT and
      delete the drafts of 0.4.0. Deploy the service from the same commit, since the plugin
      needs its new endpoints and the service migrates to schema version 11: the selfhosted
      repo's branch `vault-colab-0.4.1` pins it and brings the role's README up to date with
      the working copy. Merge it, copy fiddler's `data/` first, then `ansible-playbook
      playbooks/fiddler/deploy.yml --tags vault_colab`. Tried on desktop on 2026-12-09 with
      the evaluation vaults, Alice and Bob, against the dev server, in a second Obsidian
      1.15.1 driven through its debugging port: the `http://` warning in **Log in**; **Show
      unsaved changes** with a note's diff, **Save ticked** with a message (one commit of
      the two ticked files), and **Revert ticked…** of Bob's edit from Alice's vault, which
      reached Bob's, its confirmation naming the file and Bob; a rename as one entry,
      reverted whole; pausing and resuming automatic sync; two cards added to one canvas
      with automatic sync off, merged with no conflict copy; **Saved by themselves** and
      **Ignored in the whole repo** in **Manage this vault's repo**, `.cache` files kept off
      the service and Bob's vault; **Largest file this device syncs** at 1 MiB on Bob's, a
      new 2 MiB file skipped and named; **Ask for a message on Save**; the notice of a force
      push, naming the dropped note; the **Guide** button. The status bar's menu too, in a
      second run with native menus off, which Obsidian on macOS draws outside the page: all
      five items, and each works. Left: the same on a phone. Found and fixed: the plugin's
      own `main.js`, 1.9 MB, was skipped by a device limit of 1 MiB; the config folder is
      now spared from a device's limit, and the second run showed `main.js` reaching Bob's
      repo under it.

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

## Live co-editing

The mechanism and its decisions (ruled on 2026-11-21) are in
[docs/design.md](docs/design.md#live-co-editing): Hocuspocus, commits after a pause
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

## Federation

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

## Parked

The design doc's [open questions](docs/design.md#open-questions), and work that may come
later. Dropped on 2026-12-09: an uptime probe of `/healthz`, live editing of canvases and
bases, login through an identity provider (OIDC), and these suggested settings: reloading
after settings or plugins changed elsewhere, notices, others' names at their cursors, one
folder for conflict copies, who may save, a commit message template, a share's end date,
live editing per share, session and invite lifetimes, and a storage quota.

- **Git LFS, later, opt in per repo** (ruled on 2026-11-21 and 2026-12-09). An owner turns
  it on for a repo whose vault needs big files; other repos keep the size limit. Open:
  whether the service fetches and pushes LFS objects through its clones, and which hosts it
  must support. Files over the maximum file size (`VAULT_COLAB_MAX_FILE_MB`, 25 MiB by
  default) are skipped until then.
- **Logging in without a password, beyond setup links** (suggested 2026-12-10). A logged-in
  device approving a new one by a short code or QR code, the plugin's own **Add a
  device**, and passkeys, which only work in a browser on the service's domain: in the
  admin page directly, and for the plugin through a browser and back by an `obsidian://`
  link carrying a one-time code, never the session token.
- **Large files without holding them in memory.** A commit carries files as base64 in JSON,
  so the service holds each one in memory a few times over, and the container needs about
  four times the maximum file size. Streaming uploads, for example one raw request per large
  file, would lift that, together with Git LFS.
