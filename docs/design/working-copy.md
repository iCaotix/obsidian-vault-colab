# Working copy and Save

Devices sync automatically, and a commit occurs only when a user saves.

**Why.** With a commit for each sync, the history contains a very large number of small commits. Without an automatic sync, an image in a live note is a broken link for the other users until the two sides sync.

**The working copy.** For each repo, the service keeps a working copy: the files of the branch, with all the changes that are synced but not saved. It is similar to a checkout with changes that are not committed. It is on the service, and all the devices of all users with access share it.

In the clone of the service, it is one commit at the ref `refs/vault-collab/work`. Its parent is the branch head, and its tree contains the files of the working copy. Each change replaces that commit (`git update-ref`). Thus the ref always contains exactly one commit on the branch. The unsaved changes are the difference between the branch head and the working copy. The table `work_changes` records who changed each path after its last save. A repo gets its working copy, without unsaved changes, when the service reads it the first time.

**Syncing against it.** The sync algorithm does not change. It uses the working copy as a replacement for the branch:

- `GET /mounts/{id}/tree` lists the subtree of the mount in the working copy. It answers the commit of the working copy as `head`, and the unsaved paths of the mount as `unsaved`. A blob read compares the sha with that subtree.
- `POST /mounts/{id}/changes` applies the changes of a device to the working copy. The service compares the expected shas with the working copy, and answers `409` for a difference. It makes the new commit of the working copy with a temporary index, and pushes nothing to the branch.
- A tree read does not always fetch, because the working copy already contains the changes through the service. The service fetches a maximum of one time in 60 seconds for each repo, and before each save, to find pushes from other Git clients.
- If there is no connection to a host, the sync does not stop. Devices continue to sync with the working copy, and only saves wait. The same applies to a branch that is deleted on the host. The working copy does not change, and saves answer `409 branch_missing` until the branch is there again.

**Save.** `POST /mounts/{id}/save` commits the unsaved changes of the mount to the branch as one commit:

1. Get the lock of the repo and fetch. If the branch head changed, apply the working copy to the new head (see below).
2. Find the unsaved paths in the mount. For a root mount, this is the full repo. For a share mount, it is only the shared folder. The save of a recipient includes the unsaved changes of the owner in that folder, and nothing outside it. A read-only share cannot save (`403`).
3. Build the commit: the tree of the branch head, with those paths as they are in the working copy, and the head as the parent. Git finds renames by content, as for all commits.
4. Set the author to the user who changed the most bytes of those paths after their last save. Put each other user who changed one of them in a `Co-authored-by:` trailer, as for live notes. The committer is Vault Collab. The message contains the name of the person who saved: `Anna: saved 4 files via Vault Collab`.
5. Push, never with force. If the host rejects the push, go back to step 1, a maximum of three times. If the branch did not move, the answer is `502 push_rejected` with the reason of the host. Then set the new head as the parent of the working copy (its tree does not change), and clear `work_changes` for the saved paths.

If there are no unsaved changes in the mount, a save answers `{"saved": 0}` and makes no commit.

**When the branch moves**, because of a push from a different Git client, the working copy follows the new head:

- A path without unsaved changes gets the version of the new head.
- An unsaved path that the new head did not change keeps its unsaved version.
- An unsaved path that the new head changed to the same content is no longer unsaved.
- If the two sides changed a `.md` or `.txt` file, it merges line by line. The version of the branch is the remote side, and the unsaved version is the local side. The result of a merge without conflicts stays unsaved.
- If the merge has a conflict, or the file is of a different type, the version of the branch stays at the path. The unsaved version becomes a conflict copy in the same folder, with the name of the user who changed it the most. The copy is also unsaved. Its name is different from all the names in the working copy and on the branch. Thus a second push on the same day does not replace the first copy.
- An edit has priority over a deletion, in the two directions.

A force push, or a move of the repo to a different host, uses the same steps with the new head. The other [Rules for edge cases](sync.md#rules-for-edge-cases) also apply.

**The plugin.**

- **Automatic sync** is a setting, which is on by default. The plugin syncs all the mounts of the vault in these conditions:
    - 2 seconds after the last change that the events of the vault report for a file outside live notes. The setting **Delay before the plugin sends changes** of the device can change this time (1 to 600 seconds).
    - One second after an event tells that the working copy changed ([Events](#events)). While the event socket is not connected, the plugin examines the heads at intervals of 30 seconds with `GET /vaults/{id}/heads`. The answer contains the head of the working copy and the number of unsaved files for each mount. A mount that this device never synced counts as changed. A desktop window behind a different app continues to sync, although macOS reports it as hidden. On a phone, the app syncs only in the foreground.
    - At intervals of 5 minutes in all conditions, for `.obsidian/`. The events of the vault do not report its changes.
    - When there is a connection to the service again after a sync that had an error. Thus an edit that was made while the service was off does not wait for the next change.
    - When the plugin starts, when a vault is selected or a repo is connected, and when the app or the network comes back.

    Only one sync runs at a time. A change during a sync starts a new sync after it, if the sync did not write that file. An automatic sync shows a notice only for a new message, for example a new conflict copy. The status bar shows the time of the last sync.
- **Save** is a command and a button in the ribbon. It syncs, saves each mount of the vault that has unsaved changes, and shows the result in a notice. A user can set Mod-S as its hotkey in the settings of Obsidian.
- **Sync now** is a command for an immediate sync. When Automatic sync is off, only Sync now and Save start a sync.
- **Obsidian version.** `minAppVersion` in `manifest.json` gives the oldest version. The plugin uses these APIs and has no alternative code for them:
    - the keychain for its tokens, and `getLanguage()`
    - `getSettingDefinitions()` for the settings tab, which the settings search of Obsidian indexes
    - `ConfirmationModal` for confirmations, and `setDestructive()` for buttons that delete data or are difficult to undo
    - `Setting.setErrorMessage()` for the error of a field below it

    The version does not identify the JavaScript engine. The engine comes with the installer on desktop and with the WebView of the system on phones. Thus the fallback encoders are necessary (see Two encoders in [Development and testing](development.md)).
- **Language.** The plugin uses the language of Obsidian (`getLanguage()`): German for `de`, and English for all others. Its texts are keys in `packages/plugin/src/i18n/en.ts`. The type checker makes sure that `de.ts` has all the keys, and a test makes sure that each text has the same `{placeholders}`. The messages of the service are always in English, for example an error that the plugin shows or the `state_detail` of a repo.
- **Pause automatic sync**, for one hour or until the user resumes it. There are commands for this, and a click on the status bar opens a menu with the same items. The menu also contains Show unsaved changes, Sync now and Save. The pause is for a phone with a bad connection, or for a move of many files. It is for each device, in `data.json`. Sync now and Save still sync. The status bar shows when the pause ends. Live notes stay live.
- The status bar shows the number of unsaved files after the time of the last sync, for example `3 unsaved`. A rename is one file. Obsidian mobile has no status bar. There, the header of the open note has an icon while something needs the user, and a tap opens the same menu, with the text of the status bar at its top. The icon shows the first of these conditions: deletions that wait, a pause of automatic sync, or unsaved files. It has no number, because Android draws the header without the styles of the plugin.

**Live notes** go into the working copy and are not committed directly. The service writes the text of a live document into the working copy 2 seconds after the last edit. While users type, it writes a maximum of 10 seconds apart. It also writes the text when the last editor leaves and when the service stops. Devices that sync get the text in some seconds. The number of bytes that each person typed goes into `work_changes`.

In [Live co-editing](live-editing.md), the branch means the working copy. The base of a document is its blob in the working copy. "Git moved meanwhile" includes the change of a device to the same file that was synced into the working copy.

**Off the service's disk.** Unsaved changes are only on the disk of the service, and it is possible that its host has no backup. Thus the service pushes the working copy to the host of the repo as `refs/vault-collab/work`. It does this a maximum of 5 minutes after a change (`VAULT_COLLAB_WORK_BACKUP_MS`), and when it stops. When it starts, it does this for each working copy that changed after its last backup.

- Each fetch also gets the copy on the host as `refs/vault-collab-host/work`. This shows if a backup is due.
- This is the only ref that the service pushes with force, because each working copy replaces the last one. It never pushes the branch with force.
- If a clone is lost, the service fetches it again together with this ref and uses the ref as the working copy. If there is no such ref, it uses the branch. The devices then also go back to that state. Thus, after a disk is lost, a maximum of 5 minutes of unsaved changes is lost, or all of them without the ref. This is accepted: the service does not own the content, and thus the last state in Git has priority.
- A new verify makes a new clone and moves the working copy of the old clone into it. After a new URL or a new branch, the clone stays and the repo is not verified. The unsaved changes stay in the clone until that verify. If the verify is not successful, the old clone also comes back. If the service stops during a verify, it puts the old clone back when it starts, before it accepts requests.
- The probe push already uses a ref outside `refs/heads/`. The web pages of Git hosts do not list such refs. If a host rejects the ref, there is no copy of the working copy on the host, and `state_detail` tells this to the owners until a backup is successful.

**Saved automatically.** The service saves changes that no user saved. The author and the co-authors are as above, and the message is `Anna: 4 files saved automatically via Vault Collab`. The owners set the time for each repo in **Manage this vault's repo** (`autosave` in `PATCH /repos/{id}`):

- `night`, the default: each night at 3:00 in the time zone of the service (that of the container, UTC if `TZ` is not set). `VAULT_COLLAB_AUTOSAVE_HOUR` sets the hour for the full service, and `off` stops the save at night.
- `idle`: after `autosave_idle_minutes` without a change (10 minutes to one week, 2 hours by default). The newest `changed_at` in `work_changes` gives the time of the last change. After an error, the service tries again 15 minutes later.
- `off`: never. The changes wait until a user saves.

The service examines the repos each minute.

**Workspace files** are on the ignore list by default ([Rules for edge cases](sync.md#rules-for-edge-cases)). If they sync, devices continuously replace each other's copy, and the two files are always unsaved.

**Data model.** The working copy and its copy on the host are refs in the clone, not columns. The table `work_changes` contains `repo_id`, `path` and `user_id`, which are together the primary key, and `bytes` and `changed_at`. Thus a clone is not only a cache. It contains the working copy, and the ref on the host is the backup of that copy.

**Dates of the files.** Git stores no time for a file. Thus the service keeps the time of the last change of each file in the table `file_dates`, and sends it with the tree as `mtime`. A device writes a pulled file with this time. A list sorted by the modified time is then the same on all devices.

- A device sends the time of its file with each change. A time in the future becomes the time of the service. If there is no time, for example from a live note, the time of the change applies.
- A row contains the blob of the file, and applies only while the file has this blob. If there is no such row, for example after a push from a different Git client, the date is the author date of the newest commit that changed the file (`BareRepo.lastChanges`). For an unsaved version that the service made, for example a merge, it is the last `changed_at`.
- A save does not change the date. Thus the notes of one automatic save keep their different dates.

**Other rules.**

- The rate limit for commit requests counts changes requests, saves, reverts, restores and undos.
- The service rejects the disconnect of a repo with unsaved changes with `409 unsaved_changes`. The changes are in its clone, which a disconnect deletes. An owner must save first.
- If push access is lost, or there is no connection to a host, the sync continues. Saves answer `no_push` or `unreachable` until an owner corrects the problem.

## Reviewing before a save

The review gives the functions stage, diff and revert of Git for the working copy, in Obsidian. It is not necessary for a save: **Save** is one click and saves all the files.

- **The list.** **Show unsaved changes** is a command and an item in the menu of the status bar. It syncs and then lists the unsaved files of the vault for each mount. Each file shows if it was added, changed or deleted. It also shows the users who changed it after its last save (from `work_changes`, with the most bytes first), and when.
    - `GET /mounts/{id}/unsaved` gives the list, limited to the mount, as for `unsaved` of the tree. Thus a recipient sees the changes of the owner in the shared folder, because a save of the recipient commits them. A read-only share shows the files without checkboxes.
    - A rename is one entry, `renamed` with its `old_path`, if Git finds it by content (`git diff-tree -M`, a similarity of 50%) and the two paths are in the mount. If an added or a deleted file is larger than 1 MiB, only files with the same content are renames (`-M100%`). The comparison of two large files can use more memory than the container has. If not, it is a deletion and a new file.
- **The diff of a file.** A click on a file shows its difference from the branch. Text (`.md`, `.txt`, `.canvas` and other text files in UTF-8) shows line by line, with three unchanged lines before and after each change. An image shows its two versions. All other files show their two sizes. The plugin calculates the diff. It reads the two blobs through the mount. The blob check also accepts the version on the branch of a file that is unsaved in the mount.
- **Save some files.** **Save selected** sends the selected files to `POST /mounts/{id}/save` as `paths`. The other files stay unsaved until a later save or the automatic save at night. The author and the co-authors come from the saved paths. A save or a revert of one path of a rename also includes the other path. Thus a commit never keeps a copy at the old path, and never deletes it before the new path is saved.
- **Revert.** **Revert selected…** changes the selected files in the working copy back to the version on the branch. Thus all the devices get the version on the branch at their next sync. An added file goes away, and a changed or deleted file comes back.
    - All the users who can save a file can also revert it: owners in the full repo, and `rw` recipients in their shared folder.
    - A confirmation shows the users whose changes are deleted, and tells that this cannot be undone. The service does not keep the reverted versions, and the next push replaces the backup ref on the host.
    - The paths are removed from `work_changes`. An open live note gets the text of the branch, as for all other changes of the working copy. It keeps edits that were typed after the revert. A revert counts as a commit request in the rate limit.
- **Revert all unsaved changes…** does the same for all the unsaved files of the vault, in each mount that the user can change, after one confirmation. It is for an error that went to all the devices before a user saw it. An example is a phone on which the contents of a folder were deleted. **Show unsaved changes** has **Select all** for the same function in the dialog.
- **A message.** Below the files is a field for the commit message. If it is empty, the service makes a message, as for all other saves. `POST /mounts/{id}/save` accepts it as `message`, and the co-authors go below it. **Save** also asks for a message if the setting **Ask for a message on Save** is on. It is off by default. Thus Mod-S is only one key combination.

**Not part of it:** a view in a side pane, a page on the service, and the compare view of the Git host for a pushed branch.

## Events

Devices sync when there is a change, and not at fixed intervals. A device keeps its changes until a pause of 2 seconds and then sends them in one changes request. That request changes the working copy of the repo, and the service tells all the applicable devices. Events contain no content, only the changed mounts and their new heads. The device then does a usual sync.

- **The socket.** `GET /events` is a WebSocket on the same port as the service, together with `/live`. The first message is `{"token": "<session token>"}`. The token is never in the URL. The service answers `{"event": "ready"}`. These limits apply:
    - The service closes a socket that does not authenticate in 10 seconds, with `4401`.
    - A message has a maximum of 4 KiB, and a user has a maximum of 20 event sockets.
    - One client address can have a maximum of 100 concurrent WebSockets, for `/events` and `/live` together, with and without a login. `VAULT_COLLAB_TRUST_PROXY` applies, as for the login limit. Above this number, the answer to an upgrade is `429`.
    - The service sends a ping each 30 seconds and closes a socket that does not answer any more.
    - When a session ends or an account is disabled, the service closes its sockets with `4403`.
- **Which devices get an event.** A working copy changes because of the changes of a device, a save, a live note, or a change of the branch. The service then sends `{"event": "changed", "mounts": [{"id", "head"}]}` to each socket of a user who has a mount with a changed path. For an owner's root mount, this is each change. For a recipient's share mount, it is only a change in the shared folder. A save does not change files, and its event goes only to the owners. The access rules of the mount apply. After a share is revoked or an owner is removed, that user gets no more events.
- **Live notes** wait. Their writes cause an event a maximum of one time in 30 seconds for each repo, because the editors of the note see them live. A different change in the repo sends the waiting event immediately. If a live write makes a new file in the repo, its event also goes out immediately. The reason is that the other devices do not have the file.
- **On the device.** The plugin keeps the socket open while it is logged in. After a lost connection, it connects again after 2, 5, 15 and 30 seconds, and then at intervals of 60 seconds. When the app or the network comes back, it connects immediately.
    - If this device already has the head of the mount, the event has no effect. This occurs when the device's own changes come back. All other events start a sync one second later. Thus a group of events makes one sync.
    - While the socket is connected, the check at intervals of 30 seconds is off. When the socket connects again, one check finds the changes that had no event. The sync at intervals of 5 minutes stays, for `.obsidian/`.

### Decisions

- The working copy is on the service, not on the devices. Thus Git is not necessary on the devices, recipients never get the repo, and all the devices see the changes of the others immediately.
- Save includes the mounts of the vault that saves: the full repo for an owner, and the shared folder for a recipient.
