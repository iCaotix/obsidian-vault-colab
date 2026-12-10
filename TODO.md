# TODO

The prioritized backlog. An item holds the decision, the sizing and a link to the
mechanism; the design is in [docs/design.md](docs/design.md). A finished item is deleted,
not checked off, and anything in it that still matters moves into the design doc or the
README.

**Contents**

- [Order of work](#order-of-work)
- [P3 — Deployment](#p3--deployment)
- [Housekeeping — Layers and splits](#housekeeping--layers-and-splits)
- [Live co-editing](#live-co-editing)
- [Federation](#federation)
- [Parked](#parked)

**Priorities.** P0 holds what stops the end-to-end test in Obsidian. P1 holds behaviour
that is wrong today, P2 what the design doc describes but the code does not have yet, P3
milestone 7, Features new work that is decided, and Housekeeping the repo itself.
[Parked](#parked) holds the design's open questions and what may come later. There is no v1
milestone (dropped on 2026-12-09): live editing and federation are built and released, and
the backlog is one list in order of priority. P0, P1, P2 and Features are empty, and their
headings come back with their next item.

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

The admin page that sets people up (decided 2026-12-10) is built on the branch
`admin-page-setup`: accounts with setup links, status, the activity log, vaults and repos,
and editing and deleting accounts. Merged, it goes out with the next plugin release, since
setup links need the plugin's `obsidian://` handler, and the service migrates to schema
version 15. Left: opening a setup link, and scanning its QR code, on a real desktop and
phone.

Alongside, on the same branch: [layers and splits](#housekeeping--layers-and-splits) for
the code that grew in two places (decided 2026-12-10), in the order of its items.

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

## Housekeeping — Layers and splits

The project is to be maintained for years, and most features landed in two places that
never got split: the service's `createApp` (one function of about 1,850 lines, every route,
rule and query inside it) and the plugin's class (about 70 methods on shared state, none of
it unit tested). The engines around them (`git/`, `sync/engine.ts`, `live/`, `federation/`,
`shared/`) are well apart already. Each item changes no behaviour, the existing tests guard
it, and it goes in commits of one area each. [federation/routes.ts](packages/service/src/federation/routes.ts)
is the pattern for route modules.

- [ ] `M` `!` **The access rules out of `createApp`.** Mount resolution (design doc: Access
      rules, steps 1 to 3), the mount's tree, blobs and unsaved files, share health, mount
      names, and the live document's path move to `domain/mounts.ts`, built from the
      database and the repo manager, with unit tests of their own. The row types they need
      go to `store/rows.ts`, where item 3 continues.
- [ ] `L` **Routes in modules.** `http/app.ts` keeps the middleware and error mapping; one
      module per area (accounts, admin, vaults, repos, shares, mounts, live), built from
      one `Deps` object and mounted with `app.route`, its handlers parsing, calling and
      answering. `requireAdmin` becomes middleware on `/admin`. Domain modules for the
      rules each area holds (applying a device's changes, accounts and setup links, vaults
      and ownership, shares) take the audit calls, one per action. The `runtime` object
      `main.ts` fills in after `createApp` gives way to that composition.
- [ ] `M` **A store.** Every row type in `store/rows.ts` (`ShareRow` is defined twice today,
      `UserRow`, `RepoRow` and `PeerRow` live in unrelated modules), and one query module
      per table, so a query such as a user by id (written 11 times) is written once.
      `RepoManager` (690 lines) hands its automatic saves and its backups to modules of
      their own.
- [ ] `L` **The plugin's class split.** `main.ts` registers and wires only; the account,
      repo and share commands, sync and its reports, review and save, the status bar and
      the settings tab get modules of their own, and `obsidian/modals.ts` (929 lines) one
      file per dialog. Text and decisions without Obsidian in them (reports, pause texts,
      alerts) become functions with tests.
- [ ] `M` **The admin page in modules.** One ES module per page, `// @ts-check` with JSDoc
      types from `shared/protocol.ts`, served from the admin folder. Its 1,300-line script
      had three layout bugs this session that no check could see.
- [ ] `M` **Tests without order.** `api.test.ts` (1,200 lines) and `admin.test.ts` share one
      database across their `describe` blocks, and later tests rely on earlier ones' state.
      Each block gets its own service and people from a shared fixture.
- [ ] `S` **Compatibility shims out.** Plugin and service always ship together in 0.x, so
      nothing keeps an older plugin working with a newer service or the reverse (ruled on
      2026-12-10, design doc: Upgrades): the `/mounts/:id/commit` alias and the protocol's
      fields marked "missing from services older than…" with the code that allows for them
      go.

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
