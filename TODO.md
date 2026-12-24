# TODO

This is the open work, sorted by priority. The design is in [docs/design.md](docs/design.md).

**Contents**

- [How to use this file](#how-to-use-this-file)
- [P1](#p1)
- [P2](#p2)
- [P3](#p3)
- [Parked](#parked)
- [Ideas](#ideas)

## How to use this file

**Priority.** P1, P2 and P3 contain the decided work. In each table, the first item is the
first to do. Parked and Ideas contain work that is not decided, and their sequence is not a
priority. When a human decides to do such an item, move it to a priority.

**Add an item.** Add a row to a table, and add the details below the table. The type, the size
and the work are only in the table.

**Complete an item.** Delete its row and its details, and do not check it off. Move the parts
that are still important to the documents in [docs/](docs/). If only the part of a human
remains, keep the item with only these steps.

**Type.** *Problem*: a function that is incorrect or missing for a safe use. *Test*: a test
that remains for a function that is built. *Feature*: a new function. *Speed*: the same
function, but faster. *Deployment*: work in the deployment repo.

**Size.** `S` is some hours, `M` is approximately one day, and `L` is more than one session. A
`?` marks a first estimate. Examine it before the work starts.

**Risk.** A `!` before the size marks work with a high risk. A mistake in this work deletes or
overwrites notes, or shows a credential to other persons, and is difficult to see or to undo.
`!` is about the effect of a mistake, not about the difficulty of the work.

**Work.** This column tells the steps that remain, in their sequence:

- *Testing*: the function is built or comes from a different plugin, and a test by hand
  remains.
- *Implementation*: the work is code, with its tests.
- *Setup*: the work is in the deployment repo.
- *Decision*: a human must answer a question first. The question is in the details. All items
  in Parked and Ideas also need the approval of a human before they start.
- *By human*: the step needs a person, for example for accounts, devices or the deployment
  repo.

---

## P1

Do this work first.

| Item | Type | Size | Work |
| --- | --- | --- | --- |
| [Remove folders that contain only empty folders](#remove-folders-that-contain-only-empty-folders) | Problem | `! S` | Implementation |
| [Test large files in pieces on the devices](#test-large-files-in-pieces-on-the-devices) | Test | `S` | Testing by human |
| [Put the service on the public internet](#put-the-service-on-the-public-internet) | Deployment | `! S` | Setup and testing by human |

### Remove folders that contain only empty folders

When a sync deletes the last file in a folder, `removeEmptied` in `sync/engine.ts` also removes
the folder. In these conditions, the folder incorrectly stays:

- The folder has an empty subfolder on this device. If a different device changes only the
  letter case of the folder name, for example from `notes` to `Notes`, the old folder stays here.
  Where letter case has no effect, the next sync of this device then undoes the rename on all
  devices.
- This device deleted the last file, and a different device deleted the full folder. The sync
  then only removes the base of the file (`drop-base`), and does not examine the folder.

**Solution:**

- A folder is empty if there are no files in it or in its subfolders. Only a `.DS_Store` has no
  effect. Remove the deepest folders first, and list each folder again immediately before its
  removal. `rmdir` is recursive, and thus a mistake here deletes notes.
- Also run `removeEmptied` after `drop-base`. A folder that is already missing must not stop the
  examination of its parent folders.
- The folder stays if it contains a file that does not sync, for example an ignored file or a file
  above the size limit. It also stays if a subfolder is excluded from the sync or cannot be
  listed, or if the service has files in the folder.

This changes the rule "A folder that was empty before stays" in [Sync](docs/design/sync.md) (Empty
folders). An empty subfolder now goes away together with its parent folder. An empty folder still
does not sync.

**Check:** in `disk.test.ts`, change the test for folders that were empty before. Add tests for a
rename of only the letter case with an empty subfolder, for a deletion on the two devices, and for
each condition in which the folder stays. Then do the rename in the dev vaults, because the
adapter of Obsidian can be different from the adapter of the tests.

### Test large files in pieces on the devices

Files go in the two directions in pieces, and an interrupted transfer continues ([Large
files](docs/design/large-files.md)). These tests remain for a human:

- Add 100 MiB on the iPad. The file must come to the Mac.
- Close Obsidian on the phone during a transfer, in the two directions. The next start must
  continue where it stopped.
- Type in a note on the phone before a large file goes out. The note must come first.
- Replace a large file on the Mac, and close Obsidian on the phone when the file comes. The
  phone must have the old file or the new file, and the Mac must not lose the file.
- Put a large file into a folder from a peer. The file must come.
- After the [deployment](#put-the-service-on-the-public-internet), look at the time of the last
  piece of 100 MiB on the iPad and the phone, against the deployed service. On desktop,
  `requestUrl` waits at least 10 minutes for the answer to the last piece.

### Put the service on the public internet

A human does the deployment from the deployment repo, which contains only the deployment. [On
the public internet](docs/design/security.md#on-the-public-internet) contains the protections,
the accepted risks and the necessary steps of the deployment. These steps remain, in this
order:

1. In the deployment repo, select the host and set `vault_collab_proxied: true`. The role then
   publishes no port, joins `ingress_net` and sets `VAULT_COLLAB_TRUST_PROXY=1`. Its container
   has the security options of `compose.yaml`. Add the Caddy vhost without `/admin` and the DNS
   name (`TODO.md` of the deployment repo).
2. From outside, do a scan of the public name: TLS and HSTS, open ports, no access to `/admin`,
   and a ZAP baseline.

## P2

Do this work after P1.

| Item | Type | Size | Work |
| --- | --- | --- | --- |
| [Test federation between machines](#test-federation-between-machines) | Test | `M` | Testing by human |
| [Test Git LFS on GitHub](#test-git-lfs-on-github) | Test | `S` | Testing by human |
| [Test web pages on more devices and browsers](#test-web-pages-on-more-devices-and-browsers) | Test | `S` | Testing by human |

### Test federation between machines

Do steps F1 to F6 of the [test procedure](docs/obsidian-test.md#federation-two-services) with
two machines, for example a server and a laptop, through the LAN and through HTTPS. The
procedure uses two services on one computer. Also test Obsidian mobile with a folder from a
peer. The mechanism is in [docs/design/federation.md](docs/design/federation.md).

### Test Git LFS on GitHub

The service and the plugin are built ([Git LFS per repo](docs/design/git-lfs.md)), and the
tests use git-http-backend with a small LFS server. Steps 1, 2 and 4 are done on a Gitea in
Docker, with a token and with a deploy key. These steps remain, on GitHub with a deploy key and
with a fine-grained token:

1. Set **Use Git LFS** to on in a vault with pictures, and save.
2. Clone the repo with `git lfs` on this Mac. Make sure that you see the pictures.
3. Make sure that a phone also gets the pictures.
4. Set it to off after the types are removed, and save. The pictures must be usual files again.

### Test web pages on more devices and browsers

Make a page of a folder in Obsidian on the phone and on the iPad. Open it in Safari, also its
footnote links, and in Firefox ([Web pages, Tests](docs/design/web-pages.md#tests)). If
possible, also open it in Safari before 16.4. The viewer must tell that the browser is too old,
and not that the link is not correct.

## P3

Do this work after P2.

| Item | Type | Size | Work |
| --- | --- | --- | --- |
| [End the sessions at peers when one device is ended](#end-the-sessions-at-peers-when-one-device-is-ended) | Problem | `S` | Implementation |
| [Sealed repos: hide the notes from the operator of the service](#sealed-repos-hide-the-notes-from-the-operator-of-the-service) | Feature | `! L` | Testing by human, decision, implementation |

### End the sessions at peers when one device is ended

A user can end the session of one device with **Logged-in devices**, for example of a lost phone.
The admin can do the same in the admin page. The service then does not tell the peers. Thus the
lost device keeps the folders from peers, because a session in use is extended. A new password
ends these sessions.

**Solution:** write the rows into `session_ends` in the transaction that ends the session, as for a
new password ([Federation](docs/design/federation.md)). The peers then end all the sessions of the
user. The devices that are still logged in get new ones.

### Sealed repos: hide the notes from the operator of the service

The service keeps only encrypted files. A device of an owner commits and pushes to the Git
host, where the files stay readable. This is an option for each repo. It is not necessary for
persons who run their own service.

An Android phone and an iPad can push to a test server with a small Git client. The next step
is a push to GitHub from the phone. The design, the results and the steps are in
[docs/encryption-plan.md](docs/encryption-plan.md).

**Decision:** the [open questions](docs/encryption-plan.md#open-questions) of the plan. For
example, do the owners of a repo share one token for the Git host, or does each owner enter
their own? Also decide first if the Git work moves to a [separate
part](#separate-the-git-work-from-the-service), because this changes most steps of the plan.

## Parked

This is possible later work.

| Item | Type | Size | Work |
| --- | --- | --- | --- |
| [Use the .gitignore of a repo when it is connected](#use-the-gitignore-of-a-repo-when-it-is-connected) | Problem | `! S` | Implementation |
| [Show a preview before the first sync of a vault with notes](#show-a-preview-before-the-first-sync-of-a-vault-with-notes) | Problem | `M?` | Implementation |
| [Count the changed bytes for the author of a save](#count-the-changed-bytes-for-the-author-of-a-save) | Problem | `S` | Implementation |
| [Correct attachments and links across the edge of a share](#correct-attachments-and-links-across-the-edge-of-a-share) | Problem | `M?` | Implementation |
| [Show the file history and restore files in Obsidian, for owners](#show-the-file-history-and-restore-files-in-obsidian-for-owners) | Feature | `L?` | Implementation |
| [Show recent changes in a side pane](#show-recent-changes-in-a-side-pane) | Feature | `M?` | Implementation |
| [Invite a person directly to a folder](#invite-a-person-directly-to-a-folder) | Feature | `M?` | Implementation |
| [Share with a group](#share-with-a-group) | Feature | `L?` | Decision, implementation |
| [Log in with a code from a different device](#log-in-with-a-code-from-a-different-device) | Feature | `M?` | Implementation |
| [Log in with a passkey](#log-in-with-a-passkey) | Feature | `L?` | Implementation |

### Use the .gitignore of a repo when it is connected

No code reads this file. Thus the plugin uploads the files that it ignored, and the service
commits them. A vault from Obsidian Git frequently has a `.gitignore`. It can contain
`.obsidian/plugins`, where the `data.json` files can contain API keys.

**Solution:** when a user connects a repo with a `.gitignore`, offer to put its patterns on the
ignore list of the repo before the first upload. Also list the patterns that cannot be used,
for example `!`.

### Show a preview before the first sync of a vault with notes

The first sync of a full vault with a full repo merges all the files and makes conflict copies.
This first step has the highest risk.

**Solution:** show the result before the sync (uploads, downloads, conflict copies) and ask.
Also give a warning when Obsidian Git or Obsidian Sync operates in the vault. Thus a user can
change safely from one of them.

### Count the changed bytes for the author of a save

For a sync, `RepoManager.stage` records the full size of each upload in `work_changes`, not the
size of the change. Live notes count the typed bytes. Thus three changes of one character in a
note of 2 KB give 6 KB to that user, and the user who wrote the note becomes the co-author.

**Solution:** for `update`, count the bytes that are different from the earlier version of the
working copy, for example the inserted and the deleted bytes of a diff. For `create`, count the
size.

**Check:** X12 and `probe-authorship.mjs` of the [scenario
tests](docs/scenario-tests.md#author-and-co-authors-of-a-save) (finding V5).

### Correct attachments and links across the edge of a share

A vault can keep its attachments in one folder, for example `Attachments/`. If a note in a
share uses a picture from there, the recipient never gets the picture. If the recipient pastes
a picture into a shared note, the picture goes into their own vault, and the owner sees a
broken embed.

**Solution:**

- **Share folder…** lists the files outside the folder that its notes embed, and offers to move
  them into it.
- In a share mount, new attachments go into the mount, for all attachment settings of the
  vault.
- A sync lists the links in a share that point to files outside it.

An embed that contains only a name is correct when the two vaults have a file with that name
(user guide: Pictures in a shared note). But it can be a different picture. Thus compare the
content, and not only the name.

### Show the file history and restore files in Obsidian, for owners

Sometimes a user must get a file back from Git, after a force push or after a deletion that was
saved. The user guide tells them to use `git checkout`.

**Solution:**

- **File history** of the open note, with its commits, the author and the date, a diff against
  the current version, and **Restore this version**
- **Recently deleted files**
- **Undo a save**, which reverts a commit

A restored version is an unsaved change as all others. Thus it goes through the review and
Save. This is only for owners, because a history for recipients is not a goal. The service must
have the commits of a file for a root mount, and a blob at a commit.

**Examples:**

- The version history of Obsidian Sync has the versions on the left, the selected version on
  the right, **Restore**, and a list of deleted files to restore some together.
- Obsidian Git also shows the last author of each line adjacent to the text. This is only on
  desktop, because it uses `git blame`. The service can run that for phones also.
- In Notion, each person who can edit a page can see its history and restore a version. Here,
  the history is already in Git, and only the view is missing.

### Show recent changes in a side pane

Live editing shows cursors. Without live editing, a device shows only the number in the status
bar. Thus a user does not see what others changed while the user was away.

**Solution:** a side pane **Recent changes**, and marks for unsaved files in the file explorer.
Shared folders have marks. The pane shows the user, the notes, the time, and if a change is
saved. It opens the note or its diff. Obsidian Sync has a similar pane, Sync history. One pane
for recent changes, unsaved files and conflicts can open with `workspace.ensureSideLeaf`. It
can also show the sync status on a phone, because Obsidian mobile has no status bar.

The inbox of Notion adds two functions: an entry stays marked until the user reads it, and the
user selects for each page which changes give a message. The
[mentions](#send-a-message-for-a-mention) can go into the same pane.

### Invite a person directly to a folder

A recipient must have an account, and only the admin makes invites. Thus a group cannot become
larger without the admin.

**Solution:** **Share folder…** accepts a person without an account. It makes one link that
creates the account, or a setup link, and the share waits for the person. A setting in the
admin page tells if owners can do this. People at peers already come through federation.

### Share with a group

A family or a small team uses one share for each person and folder. The owner must add each new
person to each folder.

**Solution:** the owner offers the folder to a group, and people join or leave the group.
Notion has this function with the same access levels as for one person.

**Decision:** who makes a group and changes its members, each owner or only the admin?

### Log in with a code from a different device

A logged-in device approves a new device with a short code. This is for a device without a
camera. (**Add a device** in the plugin shows a setup link as a QR code.)

### Log in with a passkey

Passkeys operate only in a browser on the domain of the service. The admin page can use them
directly. The plugin opens a browser, and an `obsidian://` link brings the user back. This link
contains a one-time code, never the session token.

### Not planned

These items are decided against. Do not suggest them again without a new reason.

**An accepted problem.** A device without sync state, for example after a new installation of
the plugin, uploads its copy of a note that a different device deleted. Thus the note comes
back. Remotely Save does the same (finding V3 of the [scenario
tests](docs/scenario-tests.md#findings)). A fix needs a record of deletions on the service.

**A second accepted problem.** If the service loses a clone, it uses the backup of the working
copy on the Git host, or the branch if there is no backup. The devices then also go back to that
state, and lose the unsaved changes after it. The service does not own the content. Thus the
last state in Git has priority.

**Sync and Git**

- a store for the content on the service, for example a change log, with Git only as an export.
  Git is the store, because the users own their content and it has an unlimited history
- a function that skips a file that crashed Obsidian
- a conflict solution that selects the newer or the larger file, because it loses text
- branches, staged files and amended commits
- progress while the service saves after **Save**, and while a login runs after its dialog
  closes. Now nothing shows until the notice
- the status bar of Remotely Save on a phone, because users tell that it is broken

**Work together**

- live editing of canvases and bases
- the list of the people who looked at a page, because it tells the owner what other people
  read
- a public page that changes with the notes. This is
  [decided](docs/design/web-pages.md#decided-against)
- messages by email or push while Obsidian is closed. The service has no mail server, and a
  plugin cannot get a push message

**Functions that Obsidian or other plugins have**

- databases, forms and automations, because Obsidian has Bases and community plugins for them
- synced blocks, backlinks and templates, because Obsidian has embeds, links and templates
- an AI assistant. An agent can have its own account with one shared folder. The author of its
  commits is then this account

**Service**

- an uptime probe of `/healthz`
- a login through an identity provider (OIDC)

**Settings**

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

**Functions that use the internal API of Obsidian**, because each update can break them

- the `raw` event of the vault for changes in `.obsidian/`
- the status button on a phone
- the function that keeps the phone on
- backups into File recovery

## Ideas

These ideas come from other products and from reviews of the code. For other products, these
rules apply: use the ideas, never the code.

- **Obsidian Sync:** the code of Obsidian is not open. The terms of Obsidian permit its
  examination only for the development of non-commercial plugins. Use the public API.
- **Remotely Save:** the sync code, in `pro/`, has the PolyForm Strict license.
- **Obsidian Git:** it has the MIT license.
- **Notion:** it keeps pages in its own database on its own servers. Here, notes are files in
  Git. Thus only the functions for people who work together are applicable.

| Item | Area | Type | Size | Work |
| --- | --- | --- | --- | --- |
| [Use the plugin with other people before new features](#use-the-plugin-with-other-people-before-new-features) | Architecture | Test | `M?` | Decision, testing by human |
| [Separate the Git work from the service](#separate-the-git-work-from-the-service) | Architecture | Feature | `! L?` | Decision, implementation |
| [Protect API keys and plugin code in .obsidian](#protect-api-keys-and-plugin-code-in-obsidian) | Architecture | Problem | `! M?` | Decision, implementation |
| [Show the progress of a long sync](#show-the-progress-of-a-long-sync) | Sync | Feature | `S?` | Implementation |
| [Do not download a file that only moved](#do-not-download-a-file-that-only-moved) | Sync | Speed | `S?` | Implementation |
| [Scan the vault faster](#scan-the-vault-faster) | Sync | Speed | `! M?` | Implementation |
| [Merge settings by key](#merge-settings-by-key) | Sync | Problem | `M?` | Decision, implementation |
| [Ask less frequently to reload Obsidian](#ask-less-frequently-to-reload-obsidian) | Sync | Feature | `S?` | Implementation |
| [Show a sync log](#show-a-sync-log) | Sync | Feature | `M?` | Implementation |
| [Add commands for the command line of Obsidian](#add-commands-for-the-command-line-of-obsidian) | Sync | Feature | `S?` | Implementation |
| [Open a note on the Git host](#open-a-note-on-the-git-host) | Save and history | Feature | `S?` | Implementation |
| [Mark unsaved lines in the editor](#mark-unsaved-lines-in-the-editor) | Save and history | Feature | `M?` | Implementation |
| [Keep a subfolder out of a share](#keep-a-subfolder-out-of-a-share) | Shares and people | Feature | `! M` | Implementation |
| [Test comments and suggestions with a different plugin](#test-comments-and-suggestions-with-a-different-plugin) | Shares and people | Test | `S` | Testing, decision |
| [Add an access level for comments only](#add-an-access-level-for-comments-only) | Shares and people | Feature | `! L` | Decision, implementation |
| [Send a message for a mention](#send-a-message-for-a-mention) | Shares and people | Feature | `M` | Implementation |
| [Show who is in a note, before you open it](#show-who-is-in-a-note-before-you-open-it) | Shares and people | Feature | `S` | Implementation |
| [Ask for edit access](#ask-for-edit-access) | Shares and people | Feature | `S` | Implementation |
| [Verify the encrypted file of a web page at its upload](#verify-the-encrypted-file-of-a-web-page-at-its-upload) | Web pages | Problem | `S?` | Implementation |
| [Add a limit for the web pages of all the users together](#add-a-limit-for-the-web-pages-of-all-the-users-together) | Web pages | Feature | `S?` | Implementation |
| [Set a different web page quota for one user](#set-a-different-web-page-quota-for-one-user) | Web pages | Feature | `M?` | Decision, implementation |
| [Write fewer log entries for downloads that stall](#write-fewer-log-entries-for-downloads-that-stall) | Web pages | Problem | `S?` | Implementation |
| [Set a maximum size of the document in the viewer](#set-a-maximum-size-of-the-document-in-the-viewer) | Web pages | Problem | `S?` | Implementation |
| [Store an upload without the lock of the repo](#store-an-upload-without-the-lock-of-the-repo) | Large files | Speed | `S?` | Implementation |
| [Do not compress files that do not become smaller](#do-not-compress-files-that-do-not-become-smaller) | Large files | Speed | `S?` | Implementation |
| [Ask for the next piece during the write of the current one](#ask-for-the-next-piece-during-the-write-of-the-current-one) | Large files | Speed | `S?` | Implementation |

### Changes to the architecture

These ideas answer one question: what would be different in a new start of the project? They
are not a reason to write the project again. The rules of the sync and their tests are the
most valuable part, and they operate correctly.

**The base of all the ideas:** the users own their content, and Git keeps it, with its full
history and in its usual format. The service owns the accounts, the shares and the access. It
keeps as little content as possible, and can run on a different server than Git.

**Main decision:** will a person ever run this service for people who do not trust that person?
If not, remove [sealed repos](#sealed-repos-hide-the-notes-from-the-operator-of-the-service) and
[the separate Git part](#separate-the-git-work-from-the-service) from this file.

Make this decision before more features, because the sealed repos depend on it.

**What stays:**

- All Git hosts are possible. The credential never goes to a recipient, and the service never
  pushes the branch with force.
- A save is a decision of the user.
- A conflict never loses text.
- The path checks, the small number of dependencies, a sync engine that does not use Obsidian,
  and the scenario tests in Obsidian.

### Use the plugin with other people before new features

Federation, Git LFS, web pages and the admin page are much more code than the sync engine. But
federation has no [test between two machines](#test-federation-between-machines), and the
service is not [on the public internet](#put-the-service-on-the-public-internet).

**Solution:** some persons use sync, shared folders and live editing each day for one month.
Their problems then set the priorities.

**Decision:** do new features wait until the end of this test?

### Separate the Git work from the service

[Sealed repos](docs/encryption-plan.md) are difficult because one service has the notes, the
merges and the Git credential.

**Solution:** two parts:

- **Hub:** the accounts, the shares, the access and the transfer between devices.
- **Bridge:** the Git credential and the readable text. It fetches, merges and saves.

Usually, the two parts run in one container. For a sealed repo, the bridge runs at the home of
the owner. This is the optional step 11 of the plan, but as its base. Phones then need no Git
client, SSH keys and Git LFS stay possible, and the save of a recipient does not wait for an
open device of an owner.

**Cost:** the owner of a sealed repo must have a computer at home that is always on.

**Decision:** the [main decision](#changes-to-the-architecture). If the answer is yes, does this
replace the Git client on the devices in the plan?

### Protect API keys and plugin code in .obsidian

`.obsidian/` syncs as all other folders. This has these effects:

- The `data.json` files of other plugins go into Git, and can contain API keys.
- Each owner of a repo can change the plugin code that Obsidian runs on the devices of the
  others.

**Solution:** the settings stay in Git. When a user connects a repo, the plugin lists the
`data.json` files that possibly contain a key, and offers to put them on the ignore list of the
repo. If a different user changed the code of a plugin, the device asks before it uses the new
code.

**Decision:** are the two questions necessary, or is a warning sufficient?

### Show the progress of a long sync

The first sync of a large vault shows only "syncing vault…". A phone has no status bar and
shows nothing.

**Solution:** show the number of completed files and the total, for example "120 of 4,000".
Show it in the status bar, and in a notice for a first sync. A large file shows its percentage.

### Do not download a file that only moved

When a user moves a file to a different folder, the device sends a rename. But the other
devices delete the old file and download the new one.

**Solution:** if the device has a file with the same sha, use that file. Copy it on the disk
and verify it as a download, before the sync deletes the old path.

### Scan the vault faster

Each sync lists the full vault through the adapter and asks for the size and the time of each
file. For 5,000 notes on a Mac, this takes approximately 170 ms. `vault.getFiles()` has the
same data in less than 1 ms. The difference on a phone is probably larger, but there is no
measurement.

**Solution:** use the file list of the vault, and scan only the folders that it does not
contain, for example `.obsidian/`. Remotely Save uses this type of scan.

**Risk:** if the list is not complete, for example while Obsidian starts, a missing file counts
as deleted, and all the devices delete it.

### Merge settings by key

If two devices change different settings on adjacent lines of `.obsidian/app.json`, the result
is a conflict copy in `.obsidian/`. **Show conflicts** cannot list this copy, because Obsidian
does not include hidden folders in the files of the vault.

**Solution:** merge JSON objects in the config folder key by key, with a three-way merge
against the base, as canvases merge by card. Obsidian Sync does a two-way merge, without a
base.

**Decision:** which side has priority when the two sides changed the same key?

### Ask less frequently to reload Obsidian

A sync that changed a file in `.obsidian/` offers a reload. But Obsidian applies most settings
automatically: hotkeys, the appearance, and the settings of core plugins.

**Solution:** ask only when a reload is necessary. The help of Obsidian lists these cases:
community plugins, CSS, the settings of the graph, and core plugins that were set to on or off.

### Show a sync log

Notices show the result of a sync, and they go away after some seconds.

**Solution:** **Show sync log** with the last hundreds of entries and a filter for each type.
The types are: pulled, sent, merged, skipped with the reason, and errors. The log must also
have these functions, as the sync plans of Remotely Save do:

- It tells why a file was pulled, sent or deleted: its state here, on the service and at the
  last sync.
- It tells the time for each step.
- The user can export it. A user of Remotely Save thought that the plugin deleted notes, but
  the cause was their own script.

### Add commands for the command line of Obsidian

`registerCliHandler` adds the commands of a plugin: status, sync now, save with a message,
unsaved files and conflicts. They are for scripts and for the [test
procedure](docs/obsidian-test.md), which is manual now.

### Open a note on the Git host

For owners, add **Open on the Git host** and **Open its history there** to the menu of a note.
This is a temporary solution until the [file
history](#show-the-file-history-and-restore-files-in-obsidian-for-owners) is available. The
code must know the URL forms of GitHub, GitLab, Gitea and Forgejo. Obsidian Git knows only
GitHub.

### Mark unsaved lines in the editor

**Show unsaved changes** reverts only full files.

**Solution:** a mark in the margin at each line that is different from Git. A click shows the
previous text and **Revert this change**.

### Keep a subfolder out of a share

In Notion, a subpage can have less access than its page. Here, a share always includes all its
subfolders. Thus a user must move private notes out of `Projects/Trip/` before they share it.

**Solution:** the share has a list of subfolders that the recipient does not get. The service
must apply it to the tree, blobs, changes, live notes and events. If a user adds a subfolder to
the list later, the sync of the recipient removes it. A file with the same path from the
recipient is rejected with a reason. The reason tells the recipient that the folder exists.

### Test comments and suggestions with a different plugin

In Notion, a user selects a text and writes a comment. Other people answer, and one of them
resolves it. A suggestion changes the text only after a person accepts it. The community plugin
[Relay Comments](https://community.obsidian.md/plugins/relay-comments) (MIT) has these
functions. It writes them into the note as CriticMarkup, for example `{>>comment<<}`, and tells
that it makes no network requests. Thus the comments sync as text, also into the Git history.

Test it with this plugin, before any new code:

- two people comment in one live note, and a person resolves a comment while the other types
- the name of the author, which comes from the `data.json` of that plugin
- a conflict and a merge in a line with a comment
- a web page of the note. A comment must not show on a public page

If the test is successful, describe it in the user guide. If not, the necessary functions are
known.

**Decision:** is this plugin sufficient, or must Vault Collab have its own comments?

### Add an access level for comments only

Notion has this level, between *Read only* and *Can edit*. It is only useful after the [test of
comments](#test-comments-and-suggestions-with-a-different-plugin).

**Solution:** the service accepts a change of such a user only if the note is the same without
its comments and suggestions. The live server must have the same rule, and it must examine each
update before the other people get it.

**Decision:** is this level necessary? The result of the test gives the answer.

### Send a message for a mention

`@bob` in a shared note gives Bob a message, now if Obsidian is open, and if not, at the next
start. While a user types `@`, a list shows the people who have the folder. The text in the
note stays usual text.

**Solution:** the service finds new mentions when the working copy changes, and sends a message
only to a user who has access to the note. The events contain no content now. Thus the event
only tells the mount and the path. A mention also needs a list of the messages that a user did
not read, in the database.

### Show who is in a note, before you open it

Notion shows the people on a page. Here, the names show only after the user opens the note.

**Solution:** the live server knows the names. A mark in the file explorer, as for shared
folders, can show them for the notes of a mount.

### Ask for edit access

A recipient with *Read only* clicks **Ask for edit access**, and the owner gets a notice with
**Permit**. In a small group, a message to the owner is sufficient. Thus this has the lowest
priority.

### Verify the encrypted file of a web page at its upload

The service does not decrypt a page. Thus a file that was damaged on the way
or on the disk shows only to the reader, as "The link is not correct". The user who made the
page does not know it. An upload of a large file has this check already: the service compares
the Git sha at the last piece.

**Solution:** `POST /snapshots` also gets the SHA-256 of the encrypted file. At the last piece,
the service calculates it from the file. If it is different, the service deletes the page and
answers `409 upload_mismatch`. The plugin then encrypts the page again with a new key and tries
one more time. The field is optional, thus plugins without it can still make pages.

The hash tells nothing about the content, because the key and the IV are random. This check
does not stop a person who changes the traffic on plain HTTP, because that person can also
change the hash. A page that they change does not open, because of AES-GCM.

### Add a limit for the web pages of all the users together

Now the pages can use the number of users multiplied by the quota. A page is not a new risk:
only users with an account make pages, and a note with a large attachment uses the disk in the
same way. Invited users are trusted not to fill the disk intentionally
([security.md](docs/design/security.md)).

### Set a different web page quota for one user

The admin sets the quota in the admin page. The service has no settings that the admin page
changes. Thus this needs a new table of settings.

**Decision:** can the admin page change a limit? Now all the limits of the service are
environment variables.

### Write fewer log entries for downloads that stall

`@hono/node-server` logs an error for each stream that ends with an error. Thus each reader
that stops reading writes a stack to the log. This also applies to the files of the users. The
rate limit keeps the number low.

**Open:** end the stream in a way that the library logs as an abort.

### Set a maximum size of the document in the viewer

A user can make a page whose gzip becomes many GiB. Its readers' browser tabs then stop. The
service is not affected, because it never opens a page.

**Solution:** `openSnapshot` stops at a maximum that comes from the page limit.

### Store an upload without the lock of the repo

`storeFile` keeps the lock until git stored the file. For a very large file on a small server,
this can take one minute, and all the syncs of the repo wait.

**Solution:** `hash-object` only adds an object. Only operations that replace or remove the
clone must not run at the same time.

### Do not compress files that do not become smaller

Git compresses a video or a photo when it stores it, and this has no effect on the size.

**Solution:** compress the first 64 KiB as a test. If they do not become much smaller, stop the
compression for this file. This also makes the wait for the answer to the last piece shorter.

### Ask for the next piece during the write of the current one

A download writes each piece before it asks for the next one. Thus one request in advance can
save the time of the write, and uses the memory of one more piece.
