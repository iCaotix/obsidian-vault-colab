# Sync

## Sync algorithm

Automatic sync, **Save** and **Sync now** all run the same sync. It does a three-way comparison for each file in each mount of the current vault, against the working copy ([Working copy and Save](working-copy.md)). It syncs the root mount first, and then the share mounts in the sequence of their names. If one mount has an error, the others continue. If one file has an error, the other files of the mount continue (**Files with an error** below).

1. **Scan local.** List all the files in the folder of the mount through the file-system adapter of Obsidian (`app.vault.adapter.list`, recursively). The vault API hides folders with a dot, for example `.obsidian/`. For the root mount, skip the folders of share mounts, and `data.json` and `state/` of the plugin. Normalize each path to NFC. Hash each file as a Git blob, `sha1("blob <size>\0" + content)`. If the size and the mtime are the same as in the base, use the hash from the base.
2. **Read remote.** `GET /mounts/{id}/tree` returns `head` and the remote hashes.
3. **Classify.** Compare base B, local L and remote R for each path with the table below.
4. **Pull.** Download the changed blobs and write them through the adapter, with the time of their last change ([Dates of the files](working-copy.md)). Files in the config folder get the time of the pull, because Obsidian finds a changed settings file by its time. Update the base of each pulled file immediately. See **Files that change during a pull** below.
5. **Push.** Send all the local changes of this mount in one `POST /mounts/{id}/changes`. Each update, rename and deletion contains the expected remote `sha`.
6. **On 409,** go back to step 2. The pulled files are already recorded. Thus a retry does only the remaining work. After three retries, stop and show a notice.
7. **On success,** store the new `head`, and set the base of each pushed file to the pushed content.

| Local (L and B) | Remote (R and B) | Action |
| --- | --- | --- |
| not changed | not changed | none |
| changed | not changed | push update |
| not changed | changed | pull |
| changed | changed, R = L | record as base |
| changed | changed, R ≠ L | merge ([Conflict handling](#conflict-handling)) |
| deleted | not changed | push delete |
| not changed | deleted | delete local |
| deleted | changed | pull: an edit has priority over a deletion |
| changed | deleted | push create: an edit has priority over a deletion |
| deleted | deleted | remove the base |
| new, no base | not there | push create |
| not there, no base | new | pull |
| new, no base | new, R ≠ L | merge with an empty base |

**Files that change during a pull.** The sync does a check after the download of a file, immediately before it writes over the file or deletes it. It compares the size and the time of the file with those of the scan (`mustBeUnchanged`). If the file changed, the sync writes nothing and the run starts again. Thus the typed text goes through the merge, as all other edits do. The same rule applies to a merge and to a conflict copy. If text is only in an open editor, Obsidian merges it when the file changes.

**Files with an error.** The file system can reject one file: a file without read permission, a folder that the device cannot list, a full disk, or a name that the system does not accept (`What is this?.md` from macOS on Windows or Android). The file layer of the engine gives such errors their own type (`FileError` in `sync/files.ts`). The sync then skips this file, syncs all the others, and lists the path in a notice. An error of the service still stops the mount.

- A file that the device cannot read is not a deleted file. The sync does not compare it, and sends nothing for it. This also applies to all the files of a folder that the device cannot list, and to the old path of a renamed file.
- A file that the device could not write gets no new base. Thus each sync tries it again.

**Downloads.** The sync gets small files in groups of up to 100 files or 8 MiB (`sync/batch.ts`, [the API](api.md#many-files-in-one-request)). Each group starts at the file that the sync needs now, and continues with the next files that it will possibly pull, in its sequence. Thus the device keeps only one group in memory. Files above the inline limit go one by one, in pieces ([Large files](large-files.md)).

A blob can be missing in the mount on the service (`404 blob_not_in_mount`). This means that the file changed again in the working copy after the tree was read. It frequently occurs while other users type. In the two conditions, the sync skips the file and completes the other files. The run then starts again from step 1, a maximum of three times. After that, it ends without an error and does not record its head. Thus the next event starts a new sync.

**Renames.** The plugin records the `rename` events of the vault between syncs. If the remote file at the old path did not change, the rename goes out as a `rename` operation. The history then keeps the identity of the file. If it changed, the plugin sends a deletion and a new file. A move between two mounts is always a deletion in one mount and a new file in the other. If the sync of a mount has an error or is paused, the mount keeps its recorded renames for the next run. Renames that occur during a sync also stay for the next run.

**Deletions.** A deletion goes to all devices, and a revert helps only for files that are in a save. Thus the device asks before it sends deletions in two cases (`holdDeletions` in `sync/engine.ts`):

- **Many deletions.** One sync of a mount has more deletions than the setting **Ask before more deletions than**, 20 by default. Only deletions count, not edits. A move is not a deletion: a rename event of Obsidian goes out as a rename, and without the event, a deletion and a new file with the same content are a move. Deletions that the user approved do not count.
- **An empty shared folder.** The deletions make a shared folder empty: the full mount of a recipient, or a shared folder in the root mount of the owner. The service rejects this for a recipient (`would_empty_share`), but it examines each request alone, and the plugin divides large change sets into requests of 50 changes. Thus the plugin examines all the deletions of one sync before it sends the first request.

The sync then sends none of these deletions, and syncs all the other files. The bases of the held files stay. Thus each sync finds the deletions again. The plugin records them in `heldDeletions`, the status bar shows their number, and automatic sync stops until the user answers. A dialog lists the files (`obsidian/deletions.ts`):

- **Delete all** sends the deletions in the next sync. It is not available for an empty shared folder.
- **Restore all** pulls the files again in the next sync.
- **Stop sharing** for the owner, and **Leave the share** for a recipient, end the share of a folder that would become empty.

If the user closes the dialog, the deletions wait. **Review held deletions** opens it again, and so does each **Sync now**. An answer applies only to the next sync. If that sync does not complete, the device asks again.

A device that gets a deletion from the service moves the file to the trash of the system. If that is not possible, it moves the file to `.trash/` of the vault. A file whose content comes again at a different path only moved. It is removed and does not go to the trash. `.trash/` never syncs, because each device has its own trash.

**Config folder.** `.obsidian/` syncs as all other folders, with themes, snippets, and the code and `data.json` of all the plugins. The only exceptions are `data.json` and `state/` of this plugin. Obsidian reads most settings and plugin code only when it starts. When a sync pulls a file in `.obsidian/`, the plugin offers to reload Obsidian. It asks only one time while the question is open. Later syncs do not wait, because the question can stay open for hours on a phone.

**First sync on a device.** There is no base. Thus all the files are new on the two sides. Files with equal hashes become the base, and different files go through the merge. This does not apply to the config folder. There, the version of the vault replaces the version of the device without a conflict copy, and a notice lists the files.

A device that joins a vault uses its settings and plugins. The device's own files are the defaults from a new installation of Obsidian, BRAT and the plugin, or they come from a different vault. Without this rule, a conflict copy of each file goes to all the devices and to the repo. Examples are `app.json`, `community-plugins.json`, or `main.js` of a plugin in a different build. Files that only the device has, for example the folder of BRAT, are uploaded. Notes always go through the merge and get conflict copies, because they are the work of the user.

**The state on the device.** The bases of a mount are in `state/mount-<id>.json` in the folder of the plugin. Obsidian can stop during a write of this file. Thus the plugin keeps the state from before as `mount-<id>.previous.json`, and uses it if the last one is damaged. An older state is safe, because equal content becomes the base. If the two files are damaged, the mount starts without a state, as on a new device, and a notice tells this. A note that a different device deleted can then come back. The same occurs after a new installation of the plugin, because the device uploads its copy as a new file. This is accepted. A solution needs a record of deletions on the service.

With an empty repo, the first sync only uploads, and the commit is the `Initial import`. Each device keeps its own base. Thus a laptop and a phone of one user are two clients of the same mount.

**Feedback.** An item in the status bar shows the time of the last sync and the counts (pulled, pushed, conflicts). A notice lists the files for which an action is necessary.

## Conflict handling

Text files merge automatically when the edits do not overlap. In all other conditions, the sync makes a conflict copy. Thus no work is lost. Two people frequently edit the same note between two syncs. Thus this is an important part of the system, and not a rare condition.

- **Text files** (`.md`, `.txt`, `.canvas`, `.base`, `.csv`, `.css` and `.json`, in `sync/merge.ts`): a three-way line merge of B, L and R with a diff3 implementation (`node-diff3`). After a successful merge, the plugin writes the result locally and pushes it as an update with `sha` = R.
- **Edits that overlap:** the remote version stays at the path. The local version becomes `<name> (conflict <date> <time> <user>).<ext>` in the same folder, for example `Plan (conflict 2026-11-21 14-32-05 anna).md`. The date and the time are those of the device, or those of the time zone of the service (`TZ`) for a copy that the service makes. If the name is longer than 255 bytes, it contains only the start of the first name. The plugin pushes the two files. Thus the other side also sees the conflict.
- **Live notes** have the same rule ([Live co-editing](live-editing.md)).
- **`.canvas`** merges card by card first (`mergeCanvas` in the shared package).
  - The arrays `nodes` and `edges` merge three-way by `id`, and each card merges field by field. Other top-level keys merge as one value.
  - If two people each add a card, the two cards stay. A line merge cannot do this. Obsidian writes one card on each line, and the two people change the comma on the line before their card.
  - If one person moves a card and the other edits its text, the two changes stay.
  - An edit has priority over a deletion. Edges to a deleted card are removed.
  - The merge stops only if the two sides changed the same field of the same card to different values.
  - The result keeps the layout of the local file. This is the layout of Obsidian, with one card on each line, or usual JSON with its indent.
  - If the card merge stops, the plugin uses the line merge. If the branch changes below an unsaved canvas, the service merges only by card.
- **Other JSON:** after a line merge without conflicts, `JSON.parse` must accept the result. If not, the plugin makes a conflict copy.
- **`.base`:** Bases are in YAML. After a line merge without conflicts, `parseYaml` of Obsidian must accept the result. If not, the plugin makes a conflict copy. The plugin gives `parseYaml` to the sync engine. Thus the engine does not import Obsidian.
- **Binary files,** and all files above 4 MiB: they never merge. The remote version stays at the path, and the local version becomes a conflict copy.
- **An edit and a deletion:** the edit has priority (see the table in Sync algorithm). The deleted file comes back with the edit.

**Workspace files.** `.obsidian/workspace.json` and `workspace-mobile.json` change with each click and are different on each device. Thus they are on the ignore list by default ([Rules for edge cases](#rules-for-edge-cases)) and do not sync. If a device removes them from the list, they never make conflict copies. The local version has priority, and the plugin pushes it.

The plugin never writes conflict markers (`<<<<<<<`). They make rendered notes and JSON files incorrect.

**Resolving a conflict.** **Show conflicts**, and **Resolve conflict** in the file menu of a copy, open a separate view. Its code is in `obsidian/conflict-view.ts`, its logic in `conflicts.ts`, and its styles in `styles.css`.

The view finds the original from the name of the copy (`parseConflictPath`, or `isCutConflictName` for a name that was cut) and compares the two files line by line. It marks the words that are different, because a paragraph is one line in Markdown. There is no base at that time. Thus each difference is a change for which the user selects the original, the copy or the two together. The names of the sides are not "mine" and "theirs". The copy can come from a different user, or the two versions can come from two devices of the same user.

No choice is made before the user makes one. Thus the user sees all the text. The columns stack by the width of the view and not of the window. This is correct for phones, side panes and splits.

- **Done** writes the result and then deletes the copy. With this sequence, an error between the two steps causes no loss of data. It first saves the open editors of the two files and reads the files again. If one of them changed after the choices were made, it writes nothing. The view then shows the new state, and keeps the choices for changes that are still there. The edit and the deletion sync as all other changes, and a live note gets the result live.
- **Canvases, Bases and JSON** do not have "both". Done is not available while the selected lines do not parse.
- **Pictures, PDFs, text that is not UTF-8, and text above 1 MiB:** the user selects one version.
- **The original does not exist:** the copy gets its name, or is deleted. **Read-only share:** only the copy can be deleted.
- The view does not list copies in hidden folders, for example `.obsidian/`. Obsidian does not include them in the files of the vault.

The owner can always restore an older version from the [history](history.md).

## Rules for edge cases

Each rule is the simpler alternative. Thus there are fewer states that must be correct.

| Condition | Rule |
| --- | --- |
| What can be shared | Only folders, never single files, and never the root of a repo. |
| Nested shares | In one repo, the path of a share cannot contain the path of a different one. A share whose folder is missing also counts, because it is active again when the folder is back. The same folder can have more than one recipient. |
| Re-sharing | Not possible. The plugin offers **Share folder…** only in a root mount with a repo that the user owns. The menu of a folder inside a shared folder has no such item. |
| A mount name that is in use | The name must not be the name of a top-level folder in the root repo of the vault. It also must not be the name of a different mount in that vault. The plugin and the service both make sure of this. |
| A mount name that starts with a dot | Rejected. With the name `.obsidian`, the shared notes go into the config folder, and the root mount no longer syncs that folder. |
| The recipient renames the mount folder | The plugin sees the rename and updates the name of the mount through `PATCH /mounts/{id}`. Nothing moves in the owner's repo. The plugin uses the new name immediately, before the answer of the service. The reason is that a live note in the folder follows the rename immediately. With the old name, the note belongs to the vault's own repo, as a new and empty document, and the editor becomes empty. If the service rejects the rename, the old name and the old folder name come back. |
| The owner renames or moves a shared folder | The plugin prevents this in Obsidian. A notice tells the owner to stop the share first. If the owner does it outside Obsidian, the share becomes `broken` at the next commit or tree read that finds the folder missing. The tree read of a recipient then answers `409 share_broken` and not an empty list. Thus their sync pauses and changes nothing locally. The owner's plugin shows the broken share after each sync. The share is `active` again when the folder is back at its path. If not, an owner stops the share. |
| The owner deletes the shared folder | The same as for a missing path: `broken`. |
| The recipient deletes all the files of a share | The plugin does not send the deletions and asks ([Deletions](#sync-algorithm)). The service also rejects them with `409 would_empty_share`. Git has no empty folders. Thus the shared folder goes away for all users and looks broken. |
| A share is revoked or left | At the next sync, the plugin deletes a mount without local changes. It renames a mount with local changes to `<name> (unshared)`. A file that never synced also counts as a local change, for example a file above the size limit or on the ignore list. Only `.DS_Store` does not count. The folder is then part of the vault's own content. |
| Not synced | `.git/`, `data.json` and `state/` of the plugin, `.DS_Store` of Finder, `.trash/` of Obsidian, and the paths on the ignore lists of the device and of the repo. Between two Macs, `.DS_Store` only makes binary conflict copies. Each device keeps its own trash. All other files sync, also `.obsidian/`. |
| Ignore list | A setting for each device, with one pattern on each line, in a subset of the `.gitignore` syntax. A name without a slash matches a file or folder at all depths. A name with a slash is a path from the root of the vault. A slash at the end is a full folder. `*` and `?` match in a name, and `**` matches across folders. Letter case has no effect, and `!` is not available. The device never uploads, pulls or deletes a vault path that matches, and it is never live. The copy in the repo does not change. If a device removes a path from the list, it syncs the path from then on, as a new device does. The default list contains the two workspace files. |
| Ignore list of the repo | A setting for each repo that its owners change, in **Manage this vault's repo**. It has the same syntax, with repo paths. The working copy does not accept these paths from any user. The service discards changes to them, and rejects a live document for them (`409 ignored`). `GET /mounts/{id}/tree` answers the list as `ignore`, with mount paths, and devices ignore those paths as if they were on their own list. For a share mount, the list does not include patterns outside the shared folder, and the folder path is removed from the others. An exact conversion of a pattern is not always possible, for example for `**` or for a name that matches a folder above the share. The device then ignores more paths, and never fewer. Thus it never sends changes that the service discards. Files that are in Git stay there, and a device does not change them. |
| `.gitignore` | The files that a `.gitignore` of the repo ignores do not sync, if the working copy does not have them ([.gitignore](gitignore.md)). |
| Workspace files | `.obsidian/workspace.json` and `workspace-mobile.json`: on the ignore list by default. If they are not on the list, the local version has priority, and there is never a conflict copy. |
| Empty folders | Not synced, because Git does not track them. When a sync deletes the last file in a folder, for example after a rename on a different device, it also deletes the folder. It also deletes parent folders that are then empty, up to the folder of the mount, which stays. The same applies if this device and a different device both deleted the last file. A folder is empty if there are no files in it or in its subfolders. Thus empty subfolders go away together with it. Only a `.DS_Store` has no effect. The folder stays if it contains a file that does not sync, for example an ignored file, or if the service has files in it. It also stays if a subfolder is excluded from the sync or if the device cannot list one. An empty folder in which no file was deleted stays. The sync removes the folder immediately after the deletion, before its downloads. This is necessary where letter case has no effect. If not, a folder that was renamed from `notes` to `Notes` keeps its old name here, and this device renames it back for all users. |
| Names that are different only in letter case | macOS and Windows cannot store the two files. The service rejects a change that makes such a name, or that edits such a file (`409 case_collision`). If a different Git client pushed the two names, all the other files continue to sync. The devices do not sync the files of such a group, and list them in a notice. Thus a device that has only one of them never deletes the other. The group ends when a different Git client renames or deletes one file. |
| Line endings | The bytes are stored without conversion. |
| Text that is not UTF-8 | Synced as bytes, as all files, but never merged. If two sides change a text file that is not valid UTF-8, for example an old UTF-16 CSV, the result is a conflict copy. |
| Symlinks and submodules in a repo | The tree listing of the service does not include them. Thus they never go to a device. |
| Executable bit | A new file is committed without it (`100644`). An existing file keeps its mode through updates and renames. Thus a script that a different Git client made executable stays executable. |
| Large files | The plugin skips files above the maximum file size of the service (a server setting), and a notice shows the limit. This also applies to LFS files ([Git LFS per repo](git-lfs.md)). A device sees and sends the content of an LFS file, never its pointer. A device can set its own lower limit (**Largest file this device syncs**), for example for a phone that skips videos and large PDFs. It then does not pull or send larger files. They stay in their location, and the plugin lists them after a sync. This limit does not apply to the config folder (`.obsidian/`). Thus plugin updates and settings still come to the device. There, only the limit of the service applies. |
| Repo grows large | All the owners get a warning in the plugin each time that the packed size of the repo passes the next step. A step is 1 GB by default, and each repo can have its own. The service does not block changes. |
| The owner pushes from a different Git client | Permitted. The next fetch finds the push, and all the plugins see it as a remote change. |
| History rewritten (force push) | The service examines the history after each fetch, for tree reads and commits. If the stored head is no longer an ancestor of the fetched head, the service logs this and accepts the new head. It writes a note for the owners in `state_detail` of the repo. Plugins see the difference as remote changes, and local edits merge as usual. Thus all the devices delete the files that the new history does not contain. The note lists these files, the first five by name, and gives the old commit that contains them. **Recently deleted files** restores them ([History](history.md)). The plugin of each owner shows the note one time on each device, in a notice that stays until a click. There is no pause until an owner accepts the history, as there is at a verify for a moved repo. |
| Branch deleted on the host | If a fetch does not find the branch after the service saw a head, the service keeps the stored head and the working copy. Devices continue to sync with the working copy. Saves answer `409 branch_missing` until the branch is pushed again or an owner sets a different branch, which keeps the unsaved changes. An empty result for a missing branch looks like a deletion of all the files, and makes all the devices empty. A save then starts the branch again with only its own files. |
| Push access lost | The key was removed or the token expired. The syncs of owners and recipients continue in the two directions, because they use only the working copy. The next save answers `no_push`, and the repo gets the state `no_push`, until an owner corrects the credential and saves or verifies the repo again. If a fetch is also not possible, the repo becomes `unreachable`. |
| Repo moves to another host | An owner changes the URL. The service clones the repo again and makes sure that the stored head is in the new history. If it is not, the verify answers `409 history_mismatch`. The repo stays `unverified`, and nothing syncs with it until an owner confirms with `accept_history`. The plugin asks, and tells that all the devices delete the files that are not in the new history. An empty repo at the new URL answers `409 history_missing`, which an owner cannot accept, because it makes all the devices empty. The owner must push the old history there first, or connect the repo as a new one. After a correct move, there is no change for recipients. |
| An owner is removed from a repo | Their vaults lose the root mount for it. Local files stay on their device. It is not possible to remove the last owner. |
| Vault without a root repo | Permitted. Its own files stay on the device, and only its share mounts sync. |
| Offline | The sync shows a notice and changes nothing. Local edits wait for the next run. |
