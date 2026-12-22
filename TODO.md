# TODO

This is the backlog, sorted by priority. An item contains the decision, the size and a link
to the mechanism. The design is in [docs/design.md](docs/design.md). When an item is
complete, delete it and do not check it off. Move the parts that are still important to the
documents in [docs/](docs/).

**Contents**

- [Order of work](#order-of-work)
- [P1 — Wrong today](#p1--wrong-today)
- [P3 — Deployment](#p3--deployment)
- [Features](#features)
- [Federation](#federation)
- [Housekeeping](#housekeeping)
- [Parked](#parked)

**Priorities.** These are the categories:

- P0: problems that stop the end-to-end test in Obsidian.
- P1: functions that are incorrect now.
- P2: functions in the design doc that are not in the code.
- P3: the deployment.
- Features: new work that is decided.
- Housekeeping: work on the repo.
- [Parked](#parked): possible later work.

The backlog is one list in order of priority. A category without items has no heading here.

**Sizing.** `S` is some hours, `M` is approximately one day, and `L` is more than one session.
A `!` at the start marks work with a high risk. A mistake in this work deletes or overwrites
notes, or shows a credential to other persons, and is difficult to see or to undo. `!` is
about the effect of a mistake, not about the difficulty of the work.

---

## Order of work

The work after P1 is only possible with the owner, because it uses accounts, devices or the
deployment repo.

1. [Functions that are incorrect now](#p1--wrong-today): first the problems that lose text or
   files, then the problems that stop the sync or a save, then the others.
2. [Put the service on the public internet](#p3--deployment): the deployment, then a scan from
   outside.
3. [Federation between machines](#federation).
4. [Git LFS per repo](#features) on real hosts.

---

## P1 — Wrong today

**Text or files are lost.**

- [ ] `! S` **Keep the last live edit when the connection stops.** A user pastes text into a live
      note, and the connection stops before the service confirms the edit. After the new
      connection, the text is not in the editor and not in the file. The cause is `track` in
      `live/manager.ts`: Yjs sends `afterTransaction` before `update`, and the provider counts an
      edit only at `update`. Thus `note.synced` contains an edit that the service does not have.
      The merge at the new connection then sees the edit as deleted by a different user.

      Solution: call `track` at `update` and not at `afterTransaction`, with a listener that
      comes after the listener of the provider. **Check:** a test that stops the service without
      a shutdown immediately after one edit, and a test in which the user closes the note at that
      moment (`rememberBase` stores the same text).
- [ ] `! S` **Never write over an unsaved conflict copy when the branch moves.** A different Git
      client pushes two times on one day, and each push changes the same lines as an unsaved
      edit. The two conflict copies get the same name, and the second one replaces the first one.
      The cause is `followBranch` in `git/work.ts`: it compares the name only with the new branch
      head and with the copies of this run.

      Solution: also reject the names of all the paths in the working copy. **Check:** a test
      with two pushes and no save between them keeps the text of the two copies.
- [ ] `! S` **Keep files that never synced when a share ends.** `cleanUpGone` in `sync/engine.ts`
      examines only the files of the scan. The scan does not contain files above the size limit
      and files on the ignore list. If the other files have no changes, the sync deletes the full
      folder, also these files, and they do not go to the trash.

      Solution: list all the files of the folder without the filters. If a file is not in the
      base with the same content, rename the folder to `<name> (unshared)`, as for local changes.
      A `.DS_Store` file has no effect. **Check:** tests with a file above the limit and with an
      ignored file.
- [ ] `! S` **Keep the working copy when the service stops during a verify.** `verify` in
      `repos.ts` moves the clone to `<id>.git.previous` and makes a new clone. If the process ends
      at that time, the next start makes a clone from the host, and the next verify deletes
      `.previous`. The changes after the last backup on the host are then lost.

      Solution: when the service starts, before it accepts requests, move each `.previous` folder
      back to its clone. The incomplete new clone is not necessary. **Check:** a test that starts
      with only `.previous`, and a test with the two folders.

**The sync or a save stops.**

- [ ] `! M` **Sync the other files when one file has an error.** If the device cannot read or
      write one file, `syncMount` stops, and no other file of the mount syncs. Examples are a file
      without read permission, a name that the system does not accept (`What is this?.md` from
      macOS on Windows or Android), and a conflict copy whose name is too long.

      Solution: catch an error of the file system for each file in the scan and in `apply`, add
      the path to a list in `MountResult`, and tell the user the names. Errors of the service
      still stop the mount. A file that the device cannot read is not a deleted file: do not
      classify it. A file that the device could not write gets no base. Also make the name in
      `conflictPath` shorter if it is longer than 255 bytes. **Check:** the other files go in the
      two directions, and the file with the error is never deleted on the service.
- [ ] `S` **Accept changes in a repo that has names with a different letter case.** If a different
      Git client pushed `README.md` and `Readme.md`, the service rejects each change of all
      devices with `case_collision`, also changes to other files. The cause is `applyChanges` in
      `domain/changes.ts`: it examines all the paths of the mount. A Mac also gets only one of the
      two files, and no notice tells this.

      Solution: reject a change only if one of its own paths is in the group. On the device, list
      such a group from the tree in `caseCollisions`, and do not sync its paths. **Check:** a
      device that has only one of the files must not delete the other file on the service.
- [ ] `! M` **Sync names in decomposed Unicode (NFD) that come from Git.** The device changes its
      paths to NFC, but the tree of the service contains the path as Git has it. The next sync
      then sends a deletion and a new file for one path, and the service rejects all the changes
      of the mount with "a path is in the commit two times".

      Solution: the service gives NFC paths in the tree, and finds the path of Git for each change
      and each live note. An update keeps the form of the name in Git. If Git has the two forms of
      one name, use the rule for a different letter case. **Check:** pull, edit, rename and delete
      such a file, also in a shared folder.
- [ ] `S` **Save and follow the branch with a very large number of changed files.** `entriesAt` in
      `git/repo.ts` gives all the paths to `git ls-tree` as arguments. Above the limit of the
      system for arguments, `spawn` gives an error, and a save answers `500 internal`. An example
      is the first import of a large vault into a repo that has a README. When the branch then
      moves, the tree reads also answer 500, and no device syncs.

      Solution: above a total length of the paths, read the full tree one time and select the
      paths from it. **Check:** a save, a revert and a push from a different client, with more
      paths than the limit of Linux and macOS.
- [ ] `S` **Permit long lists of paths in a save and a revert.** The body limit of 64 KiB
      (`MAX_BODY_BYTES` in `http/context.ts`) applies to `save` and `revert`, but their schema
      permits many more paths. Thus **Revert all unsaved changes…** and **Save selected** answer
      413 after an error with many files, which is their most important use.

      Solution: give the two routes a larger limit after the session check, as for `changes`, that
      agrees with the maximum of the schema. Do not divide a save in the plugin, because each part
      becomes a commit. **Check:** a revert with the maximum number of paths.
- [ ] `! S` **Continue after a damaged state file.** `AdapterState.load` in `obsidian/adapters.ts`
      gives an error if `mount-<id>.json` is not valid JSON, for example when Obsidian stopped
      during its write. The mount then never syncs again on this device.

      Solution: keep the previous file as a second file, and write the new one after that. If the
      new file is not valid, use the previous one. An older base is safe, because equal content
      becomes the base. If the two files are not valid, start without a state and tell the user,
      because a deleted note can then come back (finding V3 of the
      [scenario tests](docs/scenario-tests.md#findings)).

**Other incorrect functions.**

- [ ] `S` **Tell why the host rejected a push.** For a protected branch or a file above the limit
      of the host, `save` in `repos.ts` tries again and then throws `PushRetriesExhaustedError`.
      No code changes this error into an answer. Thus the user sees "internal error".

      Solution: try again only if the branch head changed after the rejection. If not, answer with
      an `HttpError` that contains the text of the host, and write it into `state_detail`. A
      recipient does not see this text (`HOST_ERRORS` in `app.ts`).
- [ ] `S` **Send waiting changes when the service is back.** An edit during a restart of the
      service stays on the device until the next change or the next timer for the full sync. When
      the events connect again, `AutoSync.check` only asks if the service has changes.

      Solution: remember in `AutoSync` that the last sync was not successful. `check` then starts
      a sync, also if `moved` answers false.
- [ ] `S` **Merge after a rename together with an edit.** If a user renames and edits a note
      between two syncs, `planRenames` in `sync/engine.ts` stores no base content for the new
      text. The next edits on two devices then make a conflict copy, also when they change
      different lines.

      Solution: call `keepBase` for the target of the rename when its content changed.
- [ ] `S` **Do not share a folder two times with one person.** `offerShare` in `domain/shares.ts`
      does not examine shares with the state `broken`. After the folder is back, the two shares
      can be active. The check for nested shares has the same problem.

      Solution: include `broken` in the two checks. The owner stops the broken share first.
- [ ] `S` **Remove the note about a backup after a backup is successful.** `WorkBackups.run`
      writes an error into `state_detail`, and a later successful backup does not remove it. Thus
      the owner continues to see a warning.

      Solution: remove the note after a successful backup, but only if it is the note about the
      backup. A note about a rewritten history must stay.
- [ ] `S` **Use the local date in the name of a conflict copy.** `conflictPath` in the shared
      package uses UTC. Near midnight, the name contains the day before or after.

      Solution: use the local parts of the date. The service then uses its own time zone (`TZ`).

**Tests on devices.**

- [ ] `S` **Test large files in pieces on the devices.** Files go in the two directions in
      pieces, and an interrupted transfer continues ([Large files](docs/design/large-files.md)).
      These tests remain for the owner:
      - Add 100 MiB on the iPad. The file must come to the Mac.
      - Close Obsidian on the phone during a transfer, in the two directions. The next start
        must continue where it stopped.
      - Type in a note on the phone before a large file goes out. The note must come first.
      - Replace a large file on the Mac, and close Obsidian on the phone when the file comes.
        The phone must have the old file or the new file, and the Mac must not lose the file.
      - Put a large file into a folder from a peer. The file must come.

      On desktop, `requestUrl` waits at least 10 minutes for the answer to the last piece
      ([Large files](docs/design/large-files.md)). Also look at the time of the last piece of
      100 MiB on the iPad and the phone, against the deployed service.

## P3 — Deployment

The owner does the deployment from the deployment repo, which contains only the deployment.

- [ ] `! S` **Put the service on the public internet.** [On the public
      internet](docs/design/security.md#on-the-public-internet) contains the protections, the accepted
      risks and the necessary steps of the deployment. These steps remain, in this order:
      1. In the deployment repo, select the host and set `vault_colab_proxied: true`. The role
         then publishes no port, joins `ingress_net` and sets `VAULT_COLAB_TRUST_PROXY=1`. Its
         container has the security options of `compose.yaml`. Add the Caddy vhost without
         `/admin` and the DNS name (`TODO.md` of the deployment repo).
      2. From outside, do a scan of the public name: TLS and HSTS, open ports, no access to
         `/admin`, and a ZAP baseline.

## Features

- [ ] `S` **Test web pages on more devices and browsers**, with the owner. Make a page of a
      folder in Obsidian on the phone and on the iPad. Open it in Safari, also its footnote links,
      and in Firefox ([Web pages, Tests](docs/design/web-pages.md#tests)). If possible, also open
      it in Safari before 16.4. The viewer must tell that the browser is too old, and not that the
      link is not correct.
- [ ] `S` **Test Git LFS on real hosts**, with the owner. The service and the plugin are
      built ([Git LFS per repo](docs/design/git-lfs.md)), and the tests use git-http-backend
      with a small LFS server. These steps remain, on GitHub with a deploy key and with a
      fine-grained token, and on Gitea:
      1. Set **Use Git LFS** to on in a vault with pictures, and save.
      2. Clone the repo with `git lfs` on this Mac. Make sure that you see the pictures.
      3. Make sure that a phone also gets the pictures.
      4. Set it to off after the types are removed, and save. The pictures must be usual files
         again.

- [ ] `! L` **Sealed repos: hide the notes from the operator of the service.** The service keeps
      only encrypted files. A device of an owner commits and pushes to the Git host, where the
      files stay readable. This is an option for each repo. It is not necessary for persons who
      run their own service.

      An Android phone and an iPad can push to a test server with a small Git client. The next
      step is a push to GitHub from the phone. The design, the results and the steps are in
      [docs/encryption-plan.md](docs/encryption-plan.md).

## Federation

Each person runs their own service. After a peering, the users of the services can share folders
with each other. A user logs in only at their own service. The content and the access control
stay at the service that owns the repo. The mechanism is in
[docs/design/federation.md](docs/design/federation.md). The
[test procedure](docs/obsidian-test.md#federation-two-services) uses two services on one computer.

- [ ] `M` **Federation between machines.** Do steps F1 to F6 of the test procedure with two machines,
      for example a server and a laptop, through the LAN and through HTTPS. Also test Obsidian
      mobile with a folder from a peer.

- [ ] `S` **End sessions at a peer that had no connection**. A user's account can be disabled,
      or its login or password can change. The service then tells each peer one time to end the
      sessions of the user there. If a peer is off at that time, it never gets the message. A
      lost device then keeps the folders from that peer, because a session in use is extended.
      Solution: record the messages that a peer did not get, and send them again until the peer
      answers.

## Housekeeping

- [ ] `S` **Make the text about lost push access agree with the code.** The row "Push access lost"
      in [Rules for edge cases](docs/design/sync.md#rules-for-edge-cases) tells that syncs only
      pull. [Working copy](docs/design/working-copy.md) tells that the sync continues, and the code
      does this. Solution: correct the row in `sync.md`. Then remove the part for `no_push` from
      the sync engine, its result and its notice, because the service never gives this answer to
      `changes`.
- [ ] `S` **Find deleted files in the trash of the system in scenario R10.** `trashed` in
      `scripts/scenarios/scenarios.mjs` looks only in `.trash/`. If Obsidian moves the files to
      the trash of the system, the result is `loss`, although nothing is lost. The tests also put
      their files into the trash of the user. Solution: in the test vaults, replace `trashSystem`
      of the adapter with a function that answers false. Obsidian then uses `.trash/`.

## Parked

This section contains possible later work.

These items are not planned:

- a device without sync state, for example after a new installation of the plugin, uploads its
  copy of a note that a different device deleted. Thus the note comes back. Remotely Save does
  the same (finding V3 of the [scenario tests](docs/scenario-tests.md#findings)). A fix needs a
  record of deletions on the service
- an uptime probe of `/healthz`
- live editing of canvases and bases
- a login through an identity provider (OIDC)
- these suggested settings:
  - a reload after settings or plugins changed on a different device
  - notices
  - the names of other users at their cursors
  - one folder for conflict copies
  - the users who can save
  - a template for commit messages
  - an end date for a share
  - live editing for each share
  - the lifetime of sessions and invites
  - a storage limit

- a function that skips a file that crashed Obsidian
- progress while the service saves after **Save**, and while a login runs after its dialog
  closes. Now nothing shows until the notice

- **Log in without a password, with other methods than setup links**. There are two methods. In
  the first, a logged-in device approves a new device with a short code. This is for a device
  without a camera. (**Add a device** in the plugin shows a setup link as a QR code.) The second
  method is passkeys, which operate only in a browser on the domain of the service. The admin
  page can use them directly. The plugin opens a browser, and an `obsidian://` link brings the
  user back. This link contains a one-time code, never the session token.
- **File history and restore in Obsidian, for owners**. Sometimes a user must get a file back
  from Git, after a force push or after a deletion that was saved. The user guide tells them to
  use `git checkout`. Solution:
  - **File history** of the open note, with its commits, the author and the date, a diff against
    the current version, and **Restore this version**
  - **Recently deleted files**
  - **Undo a save**, which reverts a commit

  A restored version is an unsaved change as all others. Thus it goes through the review and
  Save. This is only for owners, because a history for recipients is not a goal. The service
  must have the commits of a file for a root mount, and a blob at a commit. The version history
  of Obsidian Sync is an example for the view. It has the versions on the left, the selected
  version on the right, **Restore**, and a list of deleted files to restore some together.
  Obsidian Git also shows the last author of each line adjacent to the text. This is only on
  desktop, because it uses `git blame`. The service can run that for phones also.
- **Attachments and links across the edge of a share**. A vault can keep its attachments in one
  folder, for example `Attachments/`. If a note in a share uses a picture from there, the
  recipient never gets the picture. If the recipient pastes a picture into a shared note, the
  picture goes into their own vault, and the owner sees a broken embed. Solution:
  - **Share folder…** lists the files outside the folder that its notes embed, and offers to
    move them into it.
  - In a share mount, new attachments go into the mount, for all attachment settings of the
    vault.
  - A sync lists the links in a share that point to files outside it.

  An embed that contains only a name is correct when the two vaults have a file with that name
  (user guide: Pictures in a shared note). But it can be a different picture. Thus compare the
  content, and not only the name.
- `! S` **Use the `.gitignore` of a repo when it is connected.** No code reads this file.
  Thus the plugin uploads the files that it ignored, and the service commits them. A vault
  from Obsidian Git frequently has a `.gitignore`. It can contain `.obsidian/plugins`,
  where the `data.json` files can contain API keys. Solution: when a user connects a repo
  with a `.gitignore`, offer to put its patterns on the ignore list of the repo before the
  first upload. Also list the patterns that cannot be used, for example `!`.
- `S` **Count the changed bytes for the author of a save.** For a sync, `RepoManager.stage`
  records the full size of each upload in `work_changes`, not the size of the change. Live
  notes count the typed bytes. Thus three changes of one character in a note of 2 KB give
  6 KB to that user, and the user who wrote the note becomes the co-author. Solution: for
  `update`, count the bytes that are different from the earlier version of the working
  copy, for example the inserted and the deleted bytes of a diff. For `create`, count the
  size. **Check:** X12 and `probe-authorship.mjs` of the
  [scenario tests](docs/scenario-tests.md#author-and-co-authors-of-a-save) (finding V5).
- **Invite a person directly to a folder**. A recipient must have an account, and only the admin
  makes invites. Thus a group cannot become larger without the admin.

  Solution: **Share folder…** accepts a person without an account. It makes one link that creates
  the account, or a setup link, and the share waits for the person. A setting in the admin page
  tells if owners can do this. People at peers already come through federation.
- **Changes by others while the user was away**. Live editing shows cursors. Without live
  editing, a device shows only the number in the status bar.

  Solution: a side pane **Recent changes**, and marks for unsaved files in the file explorer.
  Shared folders have marks. The pane shows the user, the notes, the time, and if a change is
  saved. It opens the note or its diff. Obsidian Sync has a similar pane, Sync history. One pane
  for recent changes, unsaved files and conflicts can open with `workspace.ensureSideLeaf`. It
  can also show the sync status on a phone, because Obsidian mobile has no status bar.
- **A preview before the first sync of a vault with notes**. The first sync of a full vault with
  a full repo merges all the files and makes conflict copies. This first step has the highest
  risk. Solution: show the result before the sync (uploads, downloads, conflict copies) and ask.
  Also give a warning when Obsidian Git or Obsidian Sync operates in the vault. Thus a user can
  change safely from one of them.
- **Share with a group**. A family or a small team uses one share for each person and folder.
  The owner must add each new person to each folder. Solution: the owner offers the folder to a
  group, and people join or leave the group.

**Ideas from Obsidian Sync**. These are functions of its core plugin that this plugin can also
have, with the public API if there is no note. The code of Obsidian is not open. The terms of
Obsidian permit its examination only for the development of non-commercial plugins. Use the
ideas, never the code.

Do not use functions that use the internal API, because each update can break them. These
functions are:

- the `raw` event of the vault for changes in `.obsidian/`
- the status button on a phone
- the function that keeps the phone on
- backups into File recovery

These are the ideas:

- **Merge settings by key**. If two devices change different settings on adjacent lines of
  `.obsidian/app.json`, the result is a conflict copy in `.obsidian/`. **Show conflicts** cannot
  list this copy, because Obsidian does not include hidden folders in the files of the vault.

  Solution: merge JSON objects in the config folder key by key, with a three-way merge against the
  base, as canvases merge by card. Open: the priority when the two sides changed the same key.
  Obsidian Sync does a two-way merge, without a base.
- **A faster scan of the vault**. Each sync lists the full vault through the adapter and asks
  for the size and the time of each file. For 5,000 notes on a Mac, this takes approximately 170
  ms. `vault.getFiles()` has the same data in less than 1 ms. The difference on a phone is
  probably larger, but there is no measurement.

  Solution: use the file list of the vault, and scan only the folders that it does not contain, for
  example `.obsidian/`. `!`: if the list is not complete, for example while Obsidian starts, a
  missing file counts as deleted, and all the devices delete it. Remotely Save uses this type of
  scan.
- **A sync log**. Notices show the result of a sync, and they go away after some seconds.
  Solution: **Show sync log** with the last hundreds of entries and a filter for each type. The
  types are: pulled, sent, merged, skipped with the reason, and errors. The log must also have
  these functions, as the sync plans of Remotely Save do:
  - It tells why a file was pulled, sent or deleted: its state here, on the service and at the
    last sync.
  - It tells the time for each step.
  - The user can export it. A user of Remotely Save thought that the plugin deleted notes, but
    the cause was their own script.
- **Keep the dates of a file**. A pulled file gets the time of the pull. Thus a list sorted by
  the modified time mixes old notes of other users with the notes of today.

  Solution: write the file with the time of its last change, which `DataWriteOptions` of Obsidian
  accept. The service must send this time with the tree. It comes from the change, or from the
  commit for a saved file. Remotely Save writes files in this way.
- **Commands for the command line of Obsidian**. `registerCliHandler` adds the commands of a
  plugin: status, sync now, save with a message, unsaved files and conflicts. They are for
  scripts and for the [test procedure](docs/obsidian-test.md), which is manual now.
- **Ask less frequently to reload Obsidian**. A sync that changed a file in `.obsidian/` offers
  a reload. But Obsidian applies most settings automatically: hotkeys, the appearance, and the
  settings of core plugins.

  Solution: ask only when a reload is necessary. The help of Obsidian lists these cases: community
  plugins, CSS, the settings of the graph, and core plugins that were set to on or off.

**Ideas from Remotely Save and Obsidian Git.** Obsidian Git has the MIT license. The sync code
of Remotely Save, in `pro/`, has the PolyForm Strict license. Use the ideas, never the code.

These functions are not included:

- end-to-end encryption, because it has its own item in [Features](#features)
- a conflict solution that selects the newer or the larger file, because it loses text
- branches, staged files and amended commits
- the status bar of Remotely Save on a phone, because users tell that it is broken

These are the ideas:

- **Progress of a long sync**. The first sync of a large vault shows only "syncing vault…". A
  phone has no status bar and shows nothing. Solution: show the number of completed files and
  the total, for example "120 of 4,000". Show it in the status bar, and in a notice for a first
  sync. A large file shows its percentage.
- **Do not download a file that only moved**. When a user moves a file to a different folder,
  the device sends a rename. But the other devices delete the old file and download the new one.
  Solution: if the device has a file with the same sha, use that file. Copy it on the disk and
  verify it as a download, before the sync deletes the old path.
- **Open a note on the Git host**. For owners, add **Open on the Git host** and **Open its
  history there** to the menu of a note. This is a temporary solution until File history is
  available. The code must know the URL forms of GitHub, GitLab, Gitea and Forgejo. Obsidian Git
  knows only GitHub.
- **Marks for unsaved lines in the editor**. **Show unsaved changes** reverts only full files.
  Solution: a mark in the margin at each line that is different from Git. A click shows the
  previous text and **Revert this change**.

**Ideas from a review of the code for large files.** These items only make the service faster:

- **Store an upload without the lock of the repo**. `storeFile` keeps the lock until git stored
  the file. For a very large file on a small server, this can take one minute, and all the syncs
  of the repo wait. `hash-object` only adds an object. Only operations that replace or remove
  the clone must not run at the same time.
- **Do not compress files that do not become smaller**. Git compresses a video or a photo when
  it stores it, and this has no effect on the size.

  Solution: compress the first 64 KiB as a test. If they do not become much smaller, stop the
  compression for this file. This also makes the wait for the answer to the last piece shorter.
- **Ask for the next piece during the write of the current one**. A download writes each piece
  before it asks for the next one. Thus one request in advance can save the time of the write,
  and uses the memory of one more piece.

**Ideas from a review of web pages.** The limits of web pages stay environment variables
(`VAULT_COLAB_MAX_PAGE_MB`, `VAULT_COLAB_PAGE_QUOTA_MB`), as all the limits of the service. A
page is not a new risk: only users with an account make pages, and a note with a large
attachment uses the disk in the same way. These items make web pages more reliable or easier to
operate:

- **Verify the encrypted file at its upload**. The service cannot open a page, because it has no
  key. Thus a file that was damaged on the way or on the disk shows only to the reader, as "The
  link is not correct". The user who made the page does not know it. An upload of a large file
  has this check already: the service compares the Git sha at the last piece.

  Solution: `POST /snapshots` also gets the SHA-256 of the encrypted file. At the last piece,
  the service calculates it from the file. If it is different, the service deletes the page and
  answers `409 upload_mismatch`. The plugin then encrypts the page again with a new key and tries
  one more time. The field is optional, thus plugins without it can still make pages. The hash
  tells nothing about the content, because the key and the IV are random. This check does not
  stop a person who changes the traffic on plain HTTP, because that person can also change the
  hash. A page that they change does not open, because of AES-GCM.
- **The limits on the page Web pages of the admin page**. Show the two limits, and for each user
  the part of the quota that their pages use.
- **A limit for all the users together**. Now the pages can use the number of users multiplied
  by the quota. Invited users are trusted not to fill the disk intentionally
  ([security.md](docs/design/security.md)).
- **A different quota for one user, set in the admin page**. The service has no settings that
  the admin page changes. Thus this needs a new table of settings.
- **Fewer log entries for downloads that stall**. `@hono/node-server` logs an error for each
  stream that ends with an error. Thus each reader that stops reading writes a stack to the log.
  This also applies to the files of the users. The rate limit keeps the number low. Open: end
  the stream in a way that the library logs as an abort.
- **A maximum size of the document in the viewer**. A user can make a page whose gzip becomes
  many GiB. Its readers' browser tabs then stop. The service is not affected, because it never
  opens a page. Solution: `openSnapshot` stops at a maximum that comes from the page limit.
- **Keep an unfinished page while its pieces still come**. The sweep deletes an unfinished page
  one hour after it was made, also when its upload still continues. This affects only a large
  page on a very slow connection. Solution: measure the time from the last piece.
