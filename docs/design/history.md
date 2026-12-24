# History, restore and undo

An owner can see the history of a file in Obsidian and get old versions back. The history is that of the branch in Git. The service keeps no versions of its own. Thus a version is there only after a save.

A restore and an undo change only the working copy, as a device does. The result is an unsaved change: it goes to all the devices, **Show unsaved changes** shows it, and the next save commits it. The history itself never changes.

- **File history** is a command for the open file, and an item in the menu of a file. It lists the versions with the time, the author, the message and the change. A click shows the difference between that version and the file now. **Restore** gives the file the content of the version.
- **Recently deleted files** lists the files that are not in the vault now. A user can restore some of them together.
- **Undo a save…** lists the last saves with their files, and takes the changes of one save back.

**Only for owners.** Recipients have no access to the history ([Non-goals](../design.md#non-goals)). The service answers `403` for a share mount, and the plugin shows the commands only for files of the vault's own repo. A request can read only commits of the branch, and not a different branch of the repo.

## The rules

- **Renames.** The history of a file continues under its earlier names. The service does not use `git log --follow`. At the first commit of a file, that option compares the file with all the files of the repo. Thus it also follows a note to its template, and reads large files into memory. The service looks for a rename only in the commit that added the file (`BareRepo.renames`).
- **Merges** of a different Git client count against their first parent. A merge that only brings a version of a different branch is not a version of the file.
- **Restore a version.** The file keeps its current path. If the current version is not in Git, the plugin asks first, because the restore deletes it.
- **Deleted files.** The list contains, in this sequence: deletions that are not saved, files that a force push removed, and deletions in the history. A file that moved without a change is not in the list. A file that is there again, also with a different letter case, is not in the list.
- **Undo.** Each file gets its content from before the save. A later edit never goes away:
    - The later edit and the undo merge, as two edits of a note ([Conflict handling](sync.md#conflict-handling)).
    - If they do not merge, the file does not change. This also applies to a file that the save added and a user edited later, and to a file that a user deleted later.
    - A file that moved goes back to its old path, with its later edits.
    - The first commit of a repo has no undo.
- **Files that do not change.** The answer lists them in `kept`, and a notice shows them:
    - the files of an undo that a user edited or deleted later, as above
    - paths on the ignore list of the repo
    - a file whose name is different only in letter case from a file that is there
    - a file, if its path is a folder now, or if one of its folders is a file now
    - `.gitattributes`, because it tells which files are in Git LFS
    - in an undo, a file whose content Git LFS does not give
- **Force push.** The ref `refs/vault-collab-lost/head` in the clone keeps the last commit of the branch before the force push. Thus Git does not delete the old commits. The clone keeps only the last force push, and never pushes the ref to the host. If the service must clone the repo again, the ref is lost.
- **Git LFS.** The service has the objects only for the commits that it fetched as the head. It gets the object of an old version when a user opens or restores this version. If the host does not have it, the answer to a restore is `409 lfs_missing`. Without this check, the pointer goes to the devices as the content.
- **Limits.** A list has a maximum of 200 versions, 500 deleted files, or 50 saves. The plugin tells if there are more.

## Code

`git/history.ts` reads `git log`, and `domain/history.ts` contains the rules. Its changes go through `RepoManager.restage`, which calculates them with the lock of the repo. In the plugin, `obsidian/history.ts` contains the commands and `obsidian/modals/history.ts` the dialogs. The rows with a diff are in `obsidian/modals/previews.ts`, also for **Show unsaved changes**.
