# TODO

The prioritized backlog. An item holds the decision, the sizing and a link to the
mechanism; the design is in [docs/design.md](docs/design.md). A finished item is deleted,
not checked off, and anything in it that still matters moves into the design doc or the
README.

**Contents**

- [Order of work](#order-of-work)
- [P3 — Deployment](#p3--deployment)
- [Features](#features)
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

Plugin 0.8.1 and its service are tried by the owner, on iOS, Android and desktop, as of
2026-12-12: syncing, a file over 15 MiB, three devices live in one note, GitHub with a
deploy key and with a token, setup links, and sharing on one service. What is left needs
the owner: accounts, devices, or the deployment repo.

1. [Put the service on the public internet](#p3--deployment): the deployment, then a scan
   from outside.
2. [Federation between machines](#federation).
3. [Git LFS per repo](#features), one switch per repo (decided 2026-12-11).

---

## P3 — Deployment

Milestone 7 of the design doc. The deploy itself is run by the owner from the deployment
repo, which holds the deployment and nothing else.

- [ ] `! S` **Put the service on the public internet** (asked on 2026-12-11). The code was
      reviewed on 2026-12-12; what holds, what is accepted and what the deployment has to
      do is in [On the public internet](docs/design.md#on-the-public-internet). Left, in
      this order: in the deployment repo, the Caddy site without `/admin`,
      `VAULT_COLAB_TRUST_PROXY=1`, the port for Caddy only, and the locked-down container of
      `compose.yaml`; then, from outside, a scan of the public name (TLS and HSTS, open
      ports, `/admin` refused, a ZAP baseline).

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

- [ ] `S` **End sessions at a peer that was out of reach** (found on 2026-12-12). Disabling
      an account, resetting its login or changing its password tells every peer once to end
      the user's sessions there. A peer that is down then never hears of it, and a lost
      device keeps the folders shared from there, as a session in use renews itself. Keep
      what a peer was not told, and tell it again until it answers.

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
  blob at a commit. Obsidian Sync's version history is a model for the view: versions on
  the left, the chosen one on the right, **Restore**, and a list of deleted files to
  restore several at once.
- **Attachments and links across a share's edge** (suggested 2026-12-11). A vault that keeps
  its attachments in one folder, such as `Attachments/`, shares notes whose pictures the
  recipient never gets, and a picture the recipient pastes into a shared note lands in
  their own vault, a broken embed for the owner. Instead: **Share folder…** names the
  files outside the folder that its notes embed and offers to move them in; inside a share
  mount, new attachments go into the mount, whatever the vault's attachment setting; a sync
  names links in a share that point outside it. An embed by name alone works when both
  vaults have a file of that name (seen 2026-12-12, user guide: Pictures in a shared note),
  but it may be another picture, so compare the content, not only the name.
- **Inviting someone straight to a folder** (suggested 2026-12-11). A share needs an
  account, and only the admin makes invites, so a group can't grow without the admin.
  Instead: **Share folder…** takes someone without an account, and makes one link that
  creates the account, or a setup link, with the share waiting for them; whether owners may
  do this is a setting in the admin page. People at peers already come through federation.
- **What others changed while I was away** (suggested 2026-12-11). Live editing shows
  cursors, but the status bar's count is all a device shows otherwise. Instead: a **Recent
  changes** side pane (who changed which notes and when, saved or not, opening the note or
  its diff), and marks for unsaved files in the file explorer, as shared folders have since
  2026-12-12. Obsidian Sync has such a pane, its Sync history. One pane for recent
  changes, unsaved files and conflicts, opened with `workspace.ensureSideLeaf`, would also
  give a phone the sync status it lacks, as Obsidian mobile has no status bar.
- **A first sync of a vault that has notes, with a dry run first** (suggested 2026-12-11).
  The first sync of a full vault against a full repo merges everything and makes conflict
  copies: the riskiest moment, and the first one. Instead: show what it will do (to upload,
  to pull, conflict copies) and ask; warn when Obsidian Git or Obsidian Sync also runs in
  the vault, so a move from either is a path, not a gamble.
- **Sharing with a group** (suggested 2026-12-11). A family or a small team takes one share
  per person and folder, and someone new is added to each by hand. Instead: a group is
  offered the folder, and people join or leave the group.

**From a look at Obsidian Sync** (2026-12-12, Obsidian 1.16.1 and its help pages): what its
core plugin does that this one could, with public API unless noted. Its code is not open, and
Obsidian's terms allow looking into it only to develop non-commercial plugins: take the ideas,
never the code. What it does with internal API stays out, since any update may break it: the
vault's `raw` event for changes in `.obsidian/`, its status button on a phone, keeping the
phone awake, and backups into File recovery.

- **Merging settings by key** (suggested 2026-12-12). Two devices that change different
  settings on neighbouring lines of `.obsidian/app.json` end in a conflict copy inside
  `.obsidian/`, which **Show conflicts** can't list, since Obsidian leaves hidden folders out
  of the vault's files. Instead: merge JSON objects in the config folder key by key, three
  ways against the base, as canvases merge by card. Open: who wins when both changed the same
  key. Sync merges two ways, without a base.
- **A faster scan of the vault** (suggested 2026-12-12). Every sync lists the whole vault
  through the adapter and asks for each file's size and time: about 170 ms for 5,000 notes on
  a Mac, where `vault.getFiles()` has the same in under 1 ms. A phone should gain more, which
  is not measured. Instead: take the vault's own file list, and walk only what it leaves out,
  hidden folders such as `.obsidian/`. `!`: a file missing from a list that is not complete
  yet, as while Obsidian starts, would count as deleted, and go from every device.
- **A sync log** (suggested 2026-12-12). What a sync did is told in notices, which are gone
  after seconds. Instead: **Show sync log**, the last few hundred entries (pulled, sent,
  merged, skipped and why, errors) with a filter for each kind.
- **Keeping a file's dates** (suggested 2026-12-12). A pulled file gets the time of the pull,
  so sorting by modified time mixes others' old notes with today's. Instead: write it with the
  time of its last change, which Obsidian's `DataWriteOptions` take. The service has to send
  that time with the tree, from the change or, for a saved file, its commit.
- **Commands for Obsidian's command line** (suggested 2026-12-12). `registerCliHandler` adds
  a plugin's own: status, sync now, save with a message, unsaved files and conflicts. For
  scripts, and for the walkthrough in the README, which is done by hand.
- **Asking less often to reload Obsidian** (suggested 2026-12-12). A sync that changed
  anything in `.obsidian/` offers a reload, though Obsidian takes over most settings by
  itself: hotkeys, appearance, core plugins' settings. Instead: ask only for what needs it by
  Obsidian's help, which is community plugins, CSS, the graph's settings, and core plugins
  turned on or off.
