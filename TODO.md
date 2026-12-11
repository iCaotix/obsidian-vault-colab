# TODO

The prioritized backlog. An item holds the decision, the sizing and a link to the
mechanism; the design is in [docs/design.md](docs/design.md). A finished item is deleted,
not checked off, and anything in it that still matters moves into the design doc or the
README.

**Contents**

- [Order of work](#order-of-work)
- [P3 — Deployment](#p3--deployment)
- [Features](#features)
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

Automatic sync with Save as the commit works on the home server, deployed through the
`vault_colab` role, with desktop Obsidian and a phone on one account (2026-12-09). P1, P2
and the features are done (2026-12-09). What is left needs the owner: accounts, devices,
or the deployment repo.

1. [Deploy the service, then publish plugin 0.7.0](#p3--deployment), in that order, and try
   on a phone what was built from 2026-12-09 to 2026-12-12, **Add a device** and a file over
   1 MiB first; desktop is tried, except that file.
2. [Test against GitHub](#p3--deployment): a throwaway repo, a deploy key and a
   fine-grained token.
3. [Test on Obsidian mobile](#p3--deployment) on iOS, together with
   [live editing on mobile](#live-co-editing); Android works.
4. [The service's memory](#live-co-editing) under its limit on the home server.
5. [Check how safe the service is on the public internet](#p3--deployment), before it gets
   a public name.
6. [Git LFS per repo](#features), one switch per repo (decided 2026-12-11).

The admin page that sets people up (decided 2026-12-10), and the layers and splits for the
code that grew in two places (decided 2026-12-10), are merged and went out with 0.5.0
(2026-12-11). The code's layout is in [docs/design.md](docs/design.md#development-and-testing).
0.6.0 (2026-12-11) needs Obsidian 1.13 and keeps the session tokens in its keychain, so each
device logs in once after the update; it adds **Add a device**, and a device's first sync
takes the vault's settings. 0.7.0 (2026-12-12) uploads files over 1 MiB raw, and the service
streams them and starts in half the memory.

---

## P3 — Deployment

Milestone 7 of the design doc. The deploy itself is run by the owner from the deployment
repo, which holds the deployment and nothing else.

- [ ] `M` **Deploy the service, then publish plugin 0.7.0, and try on a phone what was
      built from 2026-12-09 to 2026-12-12.** The service goes first: plugin 0.7.0 sends no
      changed file, however small, to a service before it, which reports no
      `max_inline_bytes` and has no `POST /mounts/{id}/blobs`. Until a device has 0.7.0, its
      0.6.0 fails to send a file over 8 MiB to the new service. 0.5.0 (2026-12-11) added the admin page that
      sets people up: accounts with setup links, their QR codes and welcome sheets, status,
      the activity log, vaults and repos; and the plugin opening a setup link
      (`obsidian://vault-colab-setup`). 0.6.0 (2026-12-11) needs Obsidian 1.13.0: the
      session tokens move to Obsidian's keychain, without a migration, so every device logs
      in once after the update; the settings tab is declared, for Obsidian's settings
      search; confirmations, destructive buttons and field errors use 1.13's own. It adds
      **Add a device**, a setup link of the user's own as a QR code (`POST /setup-links`, 15
      minutes), and a device's first sync takes the vault's settings instead of making
      conflict copies of them; the reload question no longer stalls syncing. 0.7.0
      (2026-12-12) sends files over 1 MiB as raw uploads (design doc: Large files). The tag
      `plugin-0.7.0` makes a draft release on GitHub; publish it for BRAT once the service
      runs. 0.4.1 to 0.6.0 are published; their deploy is the one 0.7.0 now makes. Deploy
      the service from the same commit, since plugin and service ship together in 0.x
      (design doc: Upgrades), the service migrates to schema version 15 (0.6.0 and 0.7.0
      add none), and it bundles its admin page with esbuild when it starts, which
      the image now carries: a branch of the deployment repo pins the commit, as
      `vault-colab-0.4.1` did, and brings the role's README up to date. Merge it, copy the
      server's `data/` first, then run the role's deploy. Left besides the phone: opening a
      setup link, and scanning its QR code, on a real desktop and phone, the admin's and the
      plugin's **Add a device**, with the first sync of a phone that has BRAT; the admin
      page on a real phone, which Chrome showed at 390 px on 2026-12-11. Tried on desktop on
      2026-12-09 with the evaluation vaults, Alice and Bob, against the dev server, in a
      second Obsidian 1.15.1 driven through its debugging port: the `http://` warning in
      **Log in**; **Show unsaved changes** with a note's diff, **Save ticked** with a
      message (one commit of the two ticked files), and **Revert ticked…** of Bob's edit
      from Alice's vault, which reached Bob's, its confirmation naming the file and Bob; a
      rename as one entry, reverted whole; pausing and resuming automatic sync; two cards
      added to one canvas with automatic sync off, merged with no conflict copy; **Saved by
      themselves** and **Ignored in the whole repo** in **Manage this vault's repo**,
      `.cache` files kept off the service and Bob's vault; **Largest file this device
      syncs** at 1 MiB on Bob's, a new 2 MiB file skipped and named; **Ask for a message on
      Save**; the notice of a force push, naming the dropped note; the **Guide** button. The
      status bar's menu too, in a second run with native menus off, which Obsidian on macOS
      draws outside the page: all five items, and each works. Left: the same on a phone.
      Found and fixed: the plugin's own `main.js`, 1.9 MB, was skipped by a device limit of
      1 MiB; the config folder is now spared from a device's limit, and the second run
      showed `main.js` reaching Bob's repo under it.

- [ ] `M` **Test against GitHub.** SSH deploy keys are proven against Gitea only, in the
      tests. HTTPS tokens are proven against git's own smart HTTP server with basic auth,
      in the tests, and against a Gitea on the home server on 2026-12-09: saves, and the
      working copy's backup ref. The second host is GitHub (ruled on 2026-11-21): a deploy
      key with write access, and a fine-grained token limited to the one repo.

- [ ] `M` **Test on Obsidian mobile, iOS.** Android works against the home server
      (2026-12-09): sync, deleting files and creating them from links, and a 4 MB picture,
      through `requestUrl`, the DataAdapter and the WebView's own `Uint8Array.toBase64()`
      and `toHex()`. Left: the same on iOS, where they are untried in Safari's WebView. The
      plugin holds a file in memory whole while it hashes and sends it, a file over 1 MiB
      as a raw upload, an `ArrayBuffer` body of `requestUrl`, since 2026-12-11: try files
      at the maximum file size, 25 MiB by default and more where `VAULT_COLAB_MAX_FILE_MB`
      raises it, on an older phone of each kind, and on Android again for the upload.

- [ ] `! M` **Check how safe the service is on the public internet** (asked on 2026-12-11).
      Today it runs on the LAN, and on the home server `/live` and `/events` go straight to
      the port with no proxy. Before it gets a public name behind Caddy, review it as an
      attacker on the internet would, against [Access rules and
      security](docs/design.md#access-rules-and-security) and the code, and write down
      what holds, what to fix, and what is accepted. **What to check:**
      **Surface:** every route that needs no session (`/login`, `/register`, `/setup`,
      `/admin`'s files, `/healthz`, the federation routes), and the WebSocket upgrades of
      `/live` and `/events`, which take the token as their first message; what Caddy should
      forward, and whether `/admin` should be reachable from outside at all or only from
      the LAN or a VPN. The service's own port must not be reachable around Caddy: with
      `VAULT_COLAB_TRUST_PROXY=1` anyone who reaches it directly picks their own
      `X-Forwarded-For` and escapes the login limit.
      **Accounts:** Argon2id's parameters, comparisons of tokens and codes in constant
      time, a login that tells known from unknown names by its timing, the per-username
      login limit used to lock someone out, invites and setup links (entropy, single use,
      lifetimes), sessions ended at peers.
      **Admin page:** its CSP, `frame-ancestors`, where its token lives, that every value is
      rendered as text; the API sends no permissive CORS.
      **Exhaustion** under the 256 MiB limit: open WebSockets and live documents per user
      and in all, slow clients (Node's `headersTimeout` and `requestTimeout`), body limits
      before the session check, big fetches, a disk filled through commits now that a
      storage quota is dropped, the rate limit buckets themselves in memory.
      **Git:** repo URLs that are options or other transports (`-o…`, `ext::`,
      `file://`; `auth_kind: none` only with `allowLocalRemotes`), `protocol.allow`,
      hooks and config of hostile repos, SSH options, the private address check and the
      known gap of a name that resolves differently after the verify, peer URLs through the
      same check, git's stderr in error answers (paths, URLs, a token in an HTTPS URL).
      **Federation:** signatures, replays, and what a malicious peer can read or do.
      **Logs:** no token or code in a URL that Caddy or the service logs.
      **Container and secrets:** non-root, read-only root file system, `cap_drop`,
      `no-new-privileges`, the master key as an environment variable (seen in `docker
      inspect`), image and npm dependencies (`npm audit`, Hono, Hocuspocus).
      **From outside:** once behind Caddy, scan the public name (TLS and HSTS, open ports,
      a ZAP baseline) and fuzz the path checks of the mount routes. **Result:** each fix an
      item of its own in P1, what is accepted written into the design doc's access rules,
      and the Caddy and role settings for a public deploy in the deployment repo.

## Features

- [ ] `! L` **Git LFS per repo, one switch** (ruled on 2026-12-11). **Use Git LFS** in
      **Manage this vault's repo**, for owners, and a list of file types filled in with
      pictures, PDF, audio, video and `zip`; everything else is the service's: the repo's
      `.gitattributes`, which holds the types, pointers in the trees, and uploading and
      downloading objects. Turning it on is always allowed; turning it off only while the
      working copy holds no LFS pointer. Devices see the content under its plain blob sha, so
      the plugin's sync protocol stays as it is. The service speaks the LFS batch API itself,
      not through `git-lfs`, so the token never reaches a storage host. The maximum file size
      stays as it is. `!` because a mistake leaves a pointer instead of a picture on every
      device, or a pointer on the host whose object never got there. The mechanism, the API
      and the tests are in [Git LFS per repo](docs/design.md#git-lfs-per-repo-proposal).
      **Check:** against Gitea and a test LFS server in `npm test`; then on GitHub with a
      deploy key and with a token: turn it on in a vault with pictures, save, clone the repo
      with `git lfs` on this Mac and see the pictures; a phone gets them too.

## Live co-editing

The mechanism and its decisions (ruled on 2026-11-21) are in
[docs/design.md](docs/design.md#live-co-editing): Hocuspocus, commits after a pause
with co-authors, cursors with names, every Markdown note in any mount, and desktop and
mobile together. Built and checked on desktop, and deployed on the home server; what is
left is mobile, and the service's memory there.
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
      lost. Passed on an Android phone against the home server on 2026-12-09, together with
      editing offline and coming back online, and editing in the background after the
      connection dropped. Left: iOS, and a tablet.

**Tests, docs and deployment**

- [ ] `S` **The service's memory on the home server.** `/live` and `/events` work there,
      straight to the port with no proxy (2026-12-09). Left is the memory under the role's
      256 MiB limit, which the server enforces: after the federation walkthrough
      with live editing, on this Mac, each container's Node process held 225 to 248 MiB,
      nearly all of it outside the JavaScript heap (about 20 MiB after a GC). On the home
      server it held 70 MiB 80 minutes after a start, with 45 opens of live notes in
      between, and no restart. Watch it over a few days of use (`docker stats`, restarts,
      `OOMKilled`), and raise the limit in the role if it climbs. Found and fixed on
      2026-12-11 in the image: the admin page's bundle at startup peaked at 211 to 256 MiB,
      since esbuild parsed all 2000 icons of `lucide-preact`'s index, and 2 of 8 starts were
      OOM-killed at 256 MiB; then `buildSync` left esbuild running, 113 MiB of it, so an idle
      container sat at about 210 MiB. With each icon from its own module and esbuild stopped
      after the bundle, a start peaks at 102 to 109 MiB, 8 of 8 started, an idle container
      holds about 97 MiB, and a 700 MiB file's upload, read and save passed 3 of 3 at 256 MiB.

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
      admin page. Left: two machines such as a server and a laptop, over the LAN and over
      HTTPS, and Obsidian mobile with a folder from a peer.

## Parked

The design doc's [open questions](docs/design.md#open-questions), and work that may come
later. Dropped on 2026-12-09: an uptime probe of `/healthz`, live editing of canvases and
bases, login through an identity provider (OIDC), and these suggested settings: reloading
after settings or plugins changed elsewhere, notices, others' names at their cursors, one
folder for conflict copies, who may save, a commit message template, a share's end date,
live editing per share, session and invite lifetimes, and a storage quota.

- **Logging in without a password, beyond setup links** (suggested 2026-12-10). A logged-in
  device approving a new one by a short code, for a device without a camera (the
  plugin's **Add a device** shows a setup link as a QR code since 2026-12-11), and passkeys, which only work in a browser on the service's domain: in the
  admin page directly, and for the plugin through a browser and back by an `obsidian://`
  link carrying a one-time code, never the session token.
- **File history and restore in Obsidian, for owners** (suggested 2026-12-11). The user
  guide sends anyone who needs a file back from Git, after a force push or a deletion that
  was saved, to `git checkout`. Instead: **File history** of the open note (its commits
  with author and date, a diff against now, **Restore this version**), **Recently deleted
  files**, and **Undo a save**, which reverts a commit. A restore becomes an unsaved change
  like any other, so it goes through review and Save. Owners only, since history for
  recipients is a non-goal. The service needs a file's commits for a root mount, and a
  blob at a commit.
- **Resolving a conflict in a view of its own** (suggested 2026-12-11). **Show conflicts**
  only lists the copies, and merging by hand is hard on a phone. Instead: the original and
  its copy side by side, mine, theirs or both per change, and **Done** deletes the copy;
  the diff of **Show unsaved changes** could serve. Pictures and PDFs get a choice of one
  version.
- **Attachments and links across a share's edge** (suggested 2026-12-11). A vault that keeps
  its attachments in one folder, such as `Attachments/`, shares notes whose pictures the
  recipient never gets, and a picture the recipient pastes into a shared note lands in
  their own vault, a broken embed for the owner. Instead: **Share folder…** names the
  files outside the folder that its notes embed and offers to move them in; inside a share
  mount, new attachments go into the mount, whatever the vault's attachment setting; a sync
  names links in a share that point outside it.
- **Inviting someone straight to a folder** (suggested 2026-12-11). A share needs an
  account, and only the admin makes invites, so a group can't grow without the admin.
  Instead: **Share folder…** takes someone without an account, and makes one link that
  creates the account, or a setup link, with the share waiting for them; whether owners may
  do this is a setting in the admin page. People at peers already come through federation.
- **What others changed while I was away** (suggested 2026-12-11). Live editing shows
  cursors, but the status bar's count is all a device shows otherwise. Instead: a **Recent
  changes** side pane (who changed which notes and when, saved or not, opening the note or
  its diff), and marks in the file explorer: shared folders and whom they go to, unsaved
  files, and share mounts.
- **A first sync of a vault that has notes, with a dry run first** (suggested 2026-12-11).
  The first sync of a full vault against a full repo merges everything and makes conflict
  copies: the riskiest moment, and the first one. Instead: show what it will do (to upload,
  to pull, conflict copies) and ask; warn when Obsidian Git or Obsidian Sync also runs in
  the vault, so a move from either is a path, not a gamble.
- **Sharing with a group** (suggested 2026-12-11). A family or a small team takes one share
  per person and folder, and someone new is added to each by hand. Instead: a group is
  offered the folder, and people join or leave the group.
