# TODO

This is the backlog, sorted by priority. An item contains the decision, the size and a link
to the mechanism. The design is in [docs/design.md](docs/design.md). When an item is
complete, delete it and do not check it off. Move the parts that are still important to the
documents in [docs/](docs/).

**Contents**

- [Order of work](#order-of-work)
- [P1 — Wrong today](#p1--wrong-today)
- [P2 — Design without code](#p2--design-without-code)
- [P3 — Deployment](#p3--deployment)
- [Features](#features)
- [Federation](#federation)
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

1. [Functions that are incorrect now](#p1--wrong-today): first the problems that can stop the
   service, then deletions.
2. [Put the service on the public internet](#p3--deployment): the deployment, then a scan from
   outside.
3. [Federation between machines](#federation).
4. [Git LFS per repo](#features), with one switch for each repo.

---

## P1 — Wrong today

- [ ] `S` **Find renames and do not load large files.** `BareRepo.renames` runs `diff-tree -M`
      for **Show unsaved changes**, for a revert, and for a save of selected files. If one
      large file was deleted and a file of a similar size was added, git loads the two files to
      compare them. An example is a video that a new video with a different name replaces.
      `core.bigFileThreshold` does not prevent this.

      With 100 MiB and 90 MiB of random data, git used 286 MiB on a Mac. The container has 256
      MiB. Thus this can stop the service for all the users. Git also found an incorrect
      rename, `R080`. `-M100%` compares only the shas, and used 6 MiB.

      Solution: use `-M100%` when an added or deleted file is larger than 1 MiB. Git then still
      finds a large file that only moved. **Check:** the same two files, in the image with 256
      MiB.
- [ ] `! M` **Ask before many files are deleted, and keep them in the trash.** A user deleted
      100 notes in a folder on one device. At its next sync, the other device deleted them and
      did not ask. **Revert all unsaved changes** helps only until the next save, also the
      automatic save at night. It never helps for a note that was not saved. The solution has
      two parts:
      - **The device that deletes asks.** If one sync has more than a set number of deletions,
        the device does not send them. It syncs the other files, lists the deleted files, and
        asks. The answer sends the deletions or restores the files. Count only deletions, not
        edits, and only above a minimum number. Remotely Save stops when 50% of all files
        changed. Thus an edit of the only note in a new vault stops it. A move is not a
        deletion. The number is a plugin setting, 20 by default. The dialog lists the files
        and has two buttons: **Delete all** and **Restore all**. Until there is an answer,
        automatic sync stops for all files.
      - **The device that receives a deletion uses the trash.** `AdapterFiles.remove` deletes
        a file permanently. Solution: use `trashSystem`, and use `trashLocal` if that is not
        successful. `.trash/` syncs now. First, remove it from the sync. If not, the trash of
        each device goes to all the other devices. A file that only moved does not go to the
        trash.

      **Check:** R10 and R11 of the [scenario tests](docs/scenario-tests.md#findings) (finding
      V1). Now they lose files: in R11, 36 of 125 files did not come back after **Revert**.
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

      Open: how long `requestUrl` waits for the answer to the last piece while the service
      stores the file. If this is too short for a very large file, the last piece can answer
      `received`, and the plugin asks again until the file is stored.
- [ ] `S` **Keep a note deleted after two people had it open.** Alice and Bob have a note live,
      the two close it, and Alice deletes it. Some seconds later, the note is there again for
      the two of them.

      The device of Bob did not sync after the text was typed. Thus its base is older than the
      text on its disk. The device probably uses that text as an edit by Bob and sends it
      again. `liveBase` in `SyncEngine.syncMount` prevents this mistake on the device that
      deletes (no local file, but a remote file), but not on the other devices.

      Solution: do the same for a local file without a remote file, when its sha is the live
      base. **Check:** a test in `sync.test.ts`, adjacent to the test "immediately after they
      typed in it live". Then test it in the two dev vaults.
- [ ] `S` **Send uploaded files together in one change request.** `SyncEngine.push` counts an
      uploaded file in the 8 MiB of a request. The [API](docs/design/api.md#commit-request)
      does not count it in one of the two limits. Thus 100 photos of 5 MiB make 100 requests and not 2. Each request
      makes a new state of the working copy and an event to each device. The limit is 60
      requests in one minute. Solution: count only inline content. There is no separate limit
      for uploaded files. The limit of 50 changes in each request stays.

- [ ] `! S` **Stop all deletions that empty a share, not only the last request.** The plugin
      sends a maximum of 50 changes in each request (`maxChangesPerCommit`). The service
      examines each request alone for `would_empty_share`. Bob deleted the 119 files of his
      share. The first 100 deletions went through, and only the last 19 got the error. After a
      **Revert** of Alice, the next sync of Bob sent the 19 deletions again, and they went
      through. Solution: the plugin examines all the deletions of one sync for each share mount
      before it sends the first request. If they delete all the files of the share, it sends
      none of them. It shows the dialog of the deletion guard, which tells that the share would
      become empty. The dialog has **Restore all**, and no **Delete all**. It also has **Leave
      the share** for a recipient, and **Stop sharing** for the owner. The check of the service
      stays. **Check:** R11 in the mode `share` of the
      [scenario tests](docs/scenario-tests.md#findings) (finding V2).
- [ ] `M` **Download many files in one request.** The first download of 1,000 notes takes 41
      seconds with the default settings, on one computer. The plugin gets one file in each
      request, one after the other. For each request, the service runs `RepoManager.fresh()`
      under the lock of the repo: 6 `git` processes, also when the file is in the cached tree.
      Parallel requests wait for the lock. It also waits while the service stores a file of a
      different device, pushes or fetches. After approximately 1,000 files, the limit of 600
      reads in one minute decreases the speed to 10 files each second. Thus 10,000 notes take
      approximately 16 minutes. The solution has two parts:
      - **Read a blob without the lock of the repo.** While the cached tree is that of the last
        known working copy, do the access check against it, without the lock and without a new
        diff of the working copy. Also keep the sizes of the files there. Then there is only one
        git process for each file or piece.
      - **A request for many files.** It sends the contents of a list of shas, up to a total
        size, as the change request does for uploads. Then one read of the rate limit gets many
        files. The response is binary: a short JSON header with the shas and the sizes, then the
        bytes of the files, one after the other. There is no base64.

      **Check:** X7 and `probe-download.mjs` of the
      [scenario tests](docs/scenario-tests.md#speed-of-the-first-download) (finding V4).
- [ ] `S` **Show a notice for each new conflict copy.** Automatic sync shows each message text
      one time only, until the next **Sync now** (`Syncing.notify`). **Show conflicts** moves a
      resolved copy to the trash. A new conflict in the same note on the same day then gets the
      same copy name, thus the same text, and the user gets no notice. Solution: a copy that is
      new in this sync always gives a notice. **Check:** X13 of the
      [scenario tests](docs/scenario-tests.md#findings) (finding V6).

## P2 — Design without code

- [ ] `S` **`GET /shares` in the API.** [The API](docs/design/api.md) lists this route, but the
      service has no route for it. The shares are in `GET /me` (`shares_owned`,
      `shares_offered`). Solution: remove the line from the document, because the plugin uses
      `/me`.

## P3 — Deployment

The owner does the deployment from the deployment repo, which contains only the deployment.

- [ ] `! S` **Put the service on the public internet.** [On the public
      internet](docs/design/security.md#on-the-public-internet) contains the protections, the accepted
      risks and the necessary steps of the deployment. These steps remain, in this order:
      1. In the deployment repo, set up the Caddy site without `/admin` and set
         `VAULT_COLAB_TRUST_PROXY=1`. Open the port only for Caddy. Use the container with the
         security options of `compose.yaml`.
      2. From outside, do a scan of the public name: TLS and HSTS, open ports, no access to
         `/admin`, and a ZAP baseline.

## Features

- [ ] `S` **Test web pages on more devices and browsers**, with the owner. Make a page of a
      folder in Obsidian on the phone and on the iPad. Open it in Safari, also its footnote links,
      and in Firefox ([Web pages, Tests](docs/design/web-pages.md#tests)). If possible, also open
      it in Safari before 16.4. The viewer must tell that the browser is too old, and not that the
      link is not correct.
- [ ] `! L` **Git LFS per repo, one switch**. Owners get **Use Git LFS** in **Manage this
      vault's repo**. There is also a list of file types, which contains pictures, PDF, audio,
      video and `zip` by default. The service does all the other work:
      - It writes the `.gitattributes` of the repo, which contains the types.
      - It writes the pointers in the trees.
      - It uploads and downloads the objects.

      An owner can always set the switch to on. They can set it to off only while the working
      copy contains no LFS pointers. Devices see the content with its usual blob sha. Thus the
      sync protocol of the plugin does not change. The service uses the LFS batch API directly,
      and not through `git-lfs`. Thus the token never goes to a storage host. The maximum file
      size does not change.

      The `!` is there because of two possible mistakes. All the devices can get a pointer as a
      replacement for a picture, or the host can have a pointer without its object. The
      mechanism, the API and the tests are in
      [Git LFS per repo](docs/git-lfs-plan.md).

      **Check:** test against Gitea and a test LFS server in `npm test`. Then do these steps on
      GitHub, with a deploy key and with a token:
      1. Set the switch to on in a vault with pictures, and save.
      2. Clone the repo with `git lfs` on this Mac. Make sure that you see the pictures.
      3. Make sure that a phone also gets the pictures.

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
