# TODO

The prioritized backlog. An item holds the decision, the sizing and a link to the
mechanism; the design is in [docs/design.md](docs/design.md). A finished item is deleted,
not checked off, and anything in it that still matters moves into the design doc or the
README.

**Contents**

- [Order of work](#order-of-work)
- [P1 — Wrong today](#p1--wrong-today)
- [P3 — Deployment](#p3--deployment)
- [Features](#features)
- [Federation](#federation)
- [Parked](#parked)

**Priorities.** P0 holds what stops the end-to-end test in Obsidian. P1 holds behaviour
that is wrong today, P2 what the design doc describes but the code does not have yet, P3
milestone 7, Features new work that is decided, and Housekeeping the repo itself.
[Parked](#parked) holds the design's open questions and what may come later. There is no v1
milestone (dropped on 2026-12-09): live editing and federation are built and released, and
the backlog is one list in order of priority. P0, P2 and Housekeeping are empty, and their
headings come back with their next item.

**Sizing.** `S` is hours, `M` is about a day, and `L` spans several sessions. A leading `!`
marks work whose mistake loses or overwrites notes, or leaks a credential, in a way that
is hard to see or hard to undo. `!` is about blast radius, not difficulty.

---

## Order of work

Plugin 0.8.1 and its service are tried by the owner, on iOS, Android and desktop, as of
2026-12-12: syncing, a file over 15 MiB, three devices live in one note, GitHub with a
deploy key and with a token, setup links, and sharing on one service. After P1, what is
left needs the owner: accounts, devices, or the deployment repo.

1. [What is wrong today](#p1--wrong-today): what can end the service first, then deletions.
2. [Put the service on the public internet](#p3--deployment): the deployment, then a scan
   from outside.
3. [Federation between machines](#federation).
4. [Git LFS per repo](#features), one switch per repo (decided 2026-12-11).

---

## P1 — Wrong today

Found on 2026-12-12 in a look at Remotely Save and Obsidian Git, in a review of the code for
large files, and in the smoke test of 0.11.0.

- [ ] `S` **Look for renames without loading large files.** `BareRepo.renames` runs
      `diff-tree -M`, for **Show unsaved changes**, a revert and a save of chosen files. Where
      one large file was deleted and another of a similar size added, such as a video replaced
      under a new name, git loads both to compare them; `core.bigFileThreshold` does not stop
      it. For 100 and 90 MiB of random data that took 286 MiB on a Mac, and the container has
      256, so it may end the service for everyone. Git also called the two a rename, `R080`,
      which they are not. `-M100%` compares shas only and took 6 MiB. Instead: use it when an
      added or deleted file is above 1 MiB, so a large file that only moved is still found.
      **Check:** the same two files, in the image with 256 MiB.
- [ ] `! M` **Ask before many files are deleted, and keep them in the trash.** A folder of
      100 notes emptied on one device was gone from the other at its next sync, without a
      question. **Revert all unsaved changes** helps only until the next save, the nightly
      one included, and never for a note that was not saved yet. Two parts:
      - **The device that deletes asks.** Above a number of deletions in one sync, it holds
        them back, syncs the rest, and asks, naming the files; the answer sends them or
        brings the files back. Count deletions only, not edits, and from a minimum number
        up: Remotely Save stops at 50% of all files changed, so editing the only note of a
        new vault trips it. A move is not a deletion. Open: the number, and what automatic
        sync does while nobody answers.
      - **The device that takes a deletion uses the trash.** `AdapterFiles.remove` deletes
        outright. Instead: `trashSystem`, and `trashLocal` where that fails. `.trash/`
        syncs today, so it has to be left out of sync first, or every device's trash
        reaches all the others. A file that only moved does not go to the trash.
- [ ] `S` **Remove folders a sync emptied.** A folder renamed or moved on one device stays
      on the others as an empty one, with its subfolders, since a sync deletes files only.
      Remove a folder, and its parents, when this sync took the last file out of it; leave
      alone one that was empty before.
- [ ] `! S` **Take over the repo's `.gitignore` when it is connected.** Nothing reads it, so
      what it kept out of Git is uploaded and committed. A vault that comes from Obsidian
      Git often has one, and it may name `.obsidian/plugins`, whose `data.json` files can
      hold API keys. Instead: connecting a repo that has a `.gitignore` offers to put its
      patterns on the repo's ignore list before the first upload, and names those that can't
      be taken over, such as `!`.
- [ ] `S` **Check large files in pieces on the devices.** In 0.10.0, files go both ways in pieces
      of 4 MiB and resume; before, one of 50 MiB closed Obsidian on phones and tablets. An
      Android phone sent 250 MiB and took 100, and a Mac and an iPad took both (2026-12-12). Left for
      the owner: 100 MiB **from** the iPad, closing Obsidian halfway, and the rest of the list in
      [docs/large-files-plan.md](docs/large-files-plan.md#order-sizes-and-checks).
- [ ] `S` **Let a note that two people had open stay deleted** (found on 2026-12-12 in the
      smoke test of 0.11.0; 0.10.0 does it too). Alice and Bob have a note live, both close
      it, and Alice deletes it: seconds later it is back for both. Bob's device never synced
      since the typing, so its base is older than the text on its disk, and it seems to take
      that text for an edit of Bob's and send it again. `liveBase` in `SyncEngine.syncMount`
      spares the device that deletes from this mistake (no local file, a remote one), not the
      others. Instead: the same for a local file without a remote one, when its sha is the
      live base. **Check:** a test beside "right after typing in it live" in `sync.test.ts`,
      then both dev vaults.
- [ ] `S` **Keep the session when a new login fails.** `AccountCommands.logIn` drops the token
      before it asks the service, so a mistyped password in **Log in** logs out a device that
      was logged in. `useSetupCode` puts the old login back; do the same here.
- [ ] `S` **Send uploaded files together in one change request.** `SyncEngine.push` counts an
      uploaded file toward the 8 MiB of a request, though the design doc says it counts toward
      neither limit: 100 photos of 5 MiB make 100 requests instead of 2, each with its own new
      state of the working copy and its own event to every device, and 60 a minute are
      allowed. Instead: count inline content only. Open: whether large files get a larger
      budget of their own, so that the first ones arrive before the last is sent, and none
      waits longer than the hour an upload is kept.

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
live editing per share, session and invite lifetimes, and a storage quota. Dropped on
2026-12-12: skipping a file that crashed Obsidian.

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
  restore several at once. Obsidian Git also shows who last wrote each line, beside the
  text, on desktop only, as it needs `git blame`; the service can run that for phones too.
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
  yet, as while Obsidian starts, would count as deleted, and go from every device. Remotely
  Save scans this way.
- **A sync log** (suggested 2026-12-12). What a sync did is told in notices, which are gone
  after seconds. Instead: **Show sync log**, the last few hundred entries (pulled, sent,
  merged, skipped and why, errors) with a filter for each kind. As Remotely Save's sync
  plans do, it should say why a file was pulled, sent or deleted (its state here, on the
  service and at the last sync) and how long each step took, and it should export: one of
  its users suspected the plugin of deleting notes, and the cause was a script of their own.
- **Keeping a file's dates** (suggested 2026-12-12). A pulled file gets the time of the pull,
  so sorting by modified time mixes others' old notes with today's. Instead: write it with the
  time of its last change, which Obsidian's `DataWriteOptions` take. The service has to send
  that time with the tree, from the change or, for a saved file, its commit. Remotely Save
  writes files this way.
- **Commands for Obsidian's command line** (suggested 2026-12-12). `registerCliHandler` adds
  a plugin's own: status, sync now, save with a message, unsaved files and conflicts. For
  scripts, and for the walkthrough in the README, which is done by hand.
- **Asking less often to reload Obsidian** (suggested 2026-12-12). A sync that changed
  anything in `.obsidian/` offers a reload, though Obsidian takes over most settings by
  itself: hotkeys, appearance, core plugins' settings. Instead: ask only for what needs it by
  Obsidian's help, which is community plugins, CSS, the graph's settings, and core plugins
  turned on or off.

**From a look at Remotely Save and Obsidian Git** (2026-12-12, Remotely Save at `34db181`,
Obsidian Git 2.44.0). Obsidian Git is under the MIT licence. Remotely Save's sync code, in
`pro/`, is under PolyForm Strict: take the ideas, never the code. Left out: end-to-end
encryption, since the service reads notes to merge them; settling a conflict by the newer or
larger file, which loses text; branches, staging and amending; and Remotely Save's status bar
on a phone, a hack that users report broken.

- **Progress of a long sync** (suggested 2026-12-12). A first sync of a large vault shows
  "syncing vault…" and nothing else, and on a phone, without a status bar, not even that.
  Instead: files done and to do, such as "120 of 4,000", in the status bar, and in a notice
  for a first sync. A single large file shows its percentage since 2026-12-12.
- **Not downloading a file that only moved** (suggested 2026-12-12). A file moved to another
  folder on one device is sent as a rename, but the others delete the old one and download the
  new: 150 MiB for two files moved on 2026-12-12, for nothing. Instead: where the device has a
  file with the sha it is about to pull, take that one, copied on disk and checked like a
  download, before the old path is deleted.
- **Opening a note on the Git host** (suggested 2026-12-12). For owners, **Open on the Git
  host** and **Open its history there**, in a note's menu: a stopgap until File history.
  Needs the URL forms of GitHub, GitLab, Gitea and Forgejo; Obsidian Git knows GitHub only.
- **Unsaved lines marked in the editor** (suggested 2026-12-12). **Show unsaved changes**
  reverts whole files only. Instead: a mark in the margin at every line that differs from
  Git, a click to see what it was, and **Revert this change**.

**From a review of the code for large files** (2026-12-12). All four only make it faster:

- **Reading a blob without the repo's lock** (suggested 2026-12-12). Every downloaded piece
  goes through `repos.fresh`: it waits for the lock, so for another device's file being
  stored, a push or a fetch, and runs four gits before the two that read the blob. Instead:
  while the cached tree is of the last known working copy, answer from it without the lock,
  and keep the files' sizes there too, which leaves one git per piece.
- **Storing an upload without the repo's lock** (suggested 2026-12-12). `storeFile` holds it
  until git has stored the file, 55 s for 250 MiB on `fiddler`, and every sync of the repo
  waits. `hash-object` only adds an object. Only what replaces or removes the clone must not
  run meanwhile.
- **Not compressing what does not shrink** (suggested 2026-12-12). Git compresses a video or a
  photo as it stores it, for nothing: 90 MiB of random data took 1.5 s on a Mac, and 0.5 s
  with `core.compression=0`. Instead: try it on the first 64 KiB, and switch it off for a file
  that hardly shrinks. It also shortens the wait for the last piece's answer, an
  [open question](docs/large-files-plan.md#open-questions) of the plan. Not measured on
  `fiddler`, where the disk may be what takes the time.
- **Asking for the next piece while one is written** (suggested 2026-12-12). A download writes
  each piece before it asks for the next. Writing 100 MiB took 4 to 5 s on the phone and the
  iPad, of 23 and 12 in all, so one piece ahead may save that, for 4 MiB more in memory.
