# Service API

The plugin uses a JSON API. All the endpoints must have a session. The exceptions are in [On the public internet](security.md#on-the-public-internet). Before the service uses a clone for a mount request, it does the path check in [Access rules](security.md). All answers contain `Cache-Control: no-store`. The reason is that `requestUrl` of Obsidian uses the HTTP cache of Chromium. That cache keeps note contents on the disk, and uses a `410` for a revoked mount again without a time limit.

| Method and path | Caller | Function | Git work |
| --- | --- | --- | --- |
| `POST /invites`, `DELETE /invites/{id}` | admin | Make an invite link, with an optional `label`, or revoke an unused link | none |
| `POST /register` | user of an invite | `{invite, username, password, author_name, author_email}` makes the account | none |
| `POST /login`, `POST /logout` | all users | Make or end a device session | none |
| `POST /setup` | user of a setup link | `{code, device_name}`: a session of the account of the link, and the vault in the link | none |
| `POST /setup-links` | all users | `{vault_id}`: a setup link for a second device of the user, with its QR code, for 15 minutes. It revokes the user's earlier unused links | none |
| `GET /me` | all users | The profile, the vaults with their mounts, the owned repos, the offered shares, the web pages | none |
| `GET /users` | all users | The users with whom a folder can be shared here: the other active accounts of this service, with the username and the author name, never an email. Not for users of peers | none |
| `GET /sessions`, `DELETE /sessions/{id}` | all users | List the logged-in devices of the user. End a session, for example of a lost device | none |
| `PATCH /me` | all users | Change the author name, the email or the password. A new password ends all other sessions of the account, here and at peers. An account without a password sets its first one without the current one | none |
| `POST /vaults`, `PATCH /vaults/{id}`, `DELETE /vaults/{id}` | user of the vault | Make, rename or delete a vault. The deletion removes its mounts, never a repo. | none |
| `POST /repos` | all users | Connect `{url, branch, auth_kind}`. The caller becomes the owner. For SSH, it returns the public key. | none |
| `POST /repos/{id}/verify` | repo owner | Clone, record the host key, push a probe | `git clone --bare`, `git push` and deletion of `refs/vault-collab/probe` |
| `PATCH /repos/{id}`, `DELETE /repos/{id}` | repo owner | Change the URL, the branch, the credential or the size alert step. `lfs_types` sets the file types for Git LFS, or LFS to off with `null` ([Git LFS per repo](git-lfs.md)): `502 lfs_unsupported`, `409 lfs_config`, `409 lfs_in_use`, `409 lfs_too_large`. Disconnect, which is rejected with `409 repo_shared` while one of its folders is shared | verify again after a change |
| `POST /repos/{id}/owners`, `DELETE /repos/{id}/owners/{user}` | repo owner | Add or remove a co-owner. It is not possible to remove the last owner. | none |
| `PUT /vaults/{id}/root` | user of the vault, repo owner | Set or clear the root repo of the vault | none |
| `POST /shares` | repo owner | Offer `{repo_id, path, recipient, mode}` | `git ls-tree` to make sure that `path` exists |
| `PATCH /shares/{id}`, `DELETE /shares/{id}` | repo owner or recipient | The owner changes `mode` or revokes the share. The recipient leaves it | none |
| `POST /shares/{id}/mounts` | recipient | Mount into `{vault_id, name}` | `git ls-tree` of the root repo of the vault, to reject a name that is in use |
| `PATCH /mounts/{id}`, `DELETE /mounts/{id}` | user of the vault | Rename a share mount, or remove it from this vault | none |
| `GET /mounts/{id}/tree` | user of the vault | `{head, files:[{path, sha, size, mtime}]}`, with paths relative to the mount. `mtime` is the [time of the last change](working-copy.md) in milliseconds | `git fetch`, `git ls-tree -r -l <head> -- <path>` |
| `GET /mounts/{id}/blob/{sha}` | user of the vault | The raw content as a stream, only if `sha` is in the current subtree of the mount. With `?offset=&length=`, only that part, with a maximum of 4 MiB | `git cat-file blob <sha>` |
| `GET /mounts/{id}/blobs?shas=` | user of the vault | Many small files in one request ([Many files in one request](#many-files-in-one-request)) | `git cat-file --batch-check`, `git cat-file --batch` |
| `POST /mounts/{id}/blobs/{sha}?size=&offset=` | user of the vault, `rw` for shares | A piece of a file that is too large for an inline change, as raw bytes: `{received}`, or `{sha, size}` after the last piece ([Large files](large-files.md)) | `git hash-object -w <file>` |
| `GET /mounts/{id}/tree` also answers `unsaved` | | The paths of the mount that are different from the branch ([Working copy and Save](working-copy.md)) | |
| `POST /mounts/{id}/ignored` | user of the vault | `{paths}` of new files: those that a `.gitignore` of the repo ignores ([.gitignore](gitignore.md)). The tree answers the version of the rules as `gitignore`. `409 gitignore_too_large` above [the limits](gitignore.md#the-limits) | `git check-ignore` |
| `POST /mounts/{id}/changes` | user of the vault, `rw` for shares | Apply changes to the working copy, each with the `mtime` of the file on the device. Returns its new `head` | see below, without the push |
| `POST /mounts/{id}/save` | user of the vault, `rw` for shares | Commit the unsaved changes of the mount to the branch: `{head, saved, commit}`. With `{paths}`, only those | fetch, build, `git push` |
| `GET /mounts/{id}/unsaved` | user of the vault | The unsaved files of the mount, each with `{path, change, old_sha, new_sha, old_size, new_size, changed_by}` (Reviewing before a save). `same_content` marks a file that only moved into Git LFS or out of it | `git diff-tree` |
| `POST /mounts/{id}/revert` | user of the vault, `rw` for shares | `{paths}`: change these unsaved files back to the version on the branch, for all devices: `{head, reverted}` | build the working copy |
| `GET /mounts/{id}/history?path=`, `GET /mounts/{id}/history/{commit}/file?path=` | repo owner, root mount | The versions of a file, and its content in one commit, also with `&offset=&length=` ([History](history.md)) | `git log`, `git cat-file` |
| `GET /mounts/{id}/deleted`, `GET /mounts/{id}/commits` | repo owner, root mount | The files that are deleted now, and the last commits of the branch with their files | `git log` |
| `POST /mounts/{id}/restore`, `POST /mounts/{id}/undo` | repo owner, root mount | `{files: [{path, commit, from_path}]}`, or `{commit}`: change the working copy back: `{head, changed, kept}` | build the working copy |
| `GET /vaults/{id}/heads` | user of the vault | The working copy `head` and the `unsaved` count of each mount, for automatic sync | fetch a maximum of one time in 60 s |
| `POST /mounts/{id}/live` | user of the vault | `{path}` of a Markdown note in the mount: `{id, mode}`, the id of its live document, and `ro` for a read-only share ([Live co-editing](live-editing.md)) | none |
| `GET /live` (WebSocket) | user of the vault | The live documents, through Hocuspocus | see Live co-editing |
| `GET /events` (WebSocket) | all users | Tells devices which mounts have a changed working copy, thus they sync ([Events](working-copy.md#events)) | none |
| `POST /snapshots`, `POST /snapshots/{id}/update`, `PUT /snapshots/{id}/share`, `POST /snapshots/{id}/data?offset=`, `DELETE /snapshots/{id}` | users of this service | Make or update an encrypted web page, send its bytes in pieces, change its key, title and path, or delete it ([Web pages](web-pages.md#the-service)) | none |
| `GET /s/{id}`, `GET /s/{id}/data` | all clients, no session | The viewer page and the encrypted file of a web page | none |
| `GET /admin` | all clients | The admin page. It logs in through `/login`, and the user must be an admin | none |
| `/admin/…` | admin | JSON for the page. `invites`. `users`: make, change, delete, disable, enable, and for one user `setup-links` (also with `reset`) and `vaults`. `vaults/{id}`: rename, delete while empty, and `root`, which sets a repo of the admin and makes the user its co-owner, or clears it. `setup-links`: list, revoke. `sessions`: end. `overview` of vaults, repos and shares. `snapshots`: list, delete. `status`. `audit`, with `?before=<id>` for older entries | unsaved count for each repo, no fetch |

Root mounts and share mounts have ids from the same table. Thus all sync calls have the same form.

## Versions

The plugin, the admin page and the services send the version of the protocol in the header `x-vault-collab-protocol`, with each request and each answer. An example is `3/2`: the sender has version 3, and can operate with version 2 or newer on the other side. A side without the header has version 1.

- The service examines the version before the session. If the two sides cannot operate together, the answer is `426 protocol_version`. Its field `outdated` gives the side that must be updated, `client` or `service`.
- The plugin also examines each answer, because an older service possibly does not know the version that the plugin needs. The sync then stops before it changes a file, and a notice tells which side to update. For a folder from a peer, only the sync of that folder stops.
- A service does the same with the requests and the answers of its peers ([Federation](federation.md)).
- The routes for browsers and for the health check have no such check: the files of the admin page, `/s/…` and `/healthz`.

`PROTOCOL` in `packages/shared/src/version.ts` contains the version of this repo, and [Upgrades](development.md#upgrades) tells when to increase it.

## Commit request

```json
{
  "changes": [
    {"op": "update", "path": "Packing.md", "sha": "a1b2…", "content": "<base64>"},
    {"op": "create", "path": "Maps/route.png", "content": "<base64>"},
    {"op": "create", "path": "Media/talk.mp4", "blob": "f7e8…"},
    {"op": "rename", "from_path": "Old.md", "path": "New.md", "sha": "c3d4…"},
    {"op": "delete", "path": "Draft.md", "sha": "e5f6…"}
  ]
}
```

## Many files in one request

`shas` contains up to 100 blob shas, separated by commas. The answer contains the files of the
mount up to the inline limit (1 MiB), in the sequence of the request, up to 8 MiB in total. It
does not contain the other files, and the device gets them one by one. The answer is binary:

1. 4 bytes, big-endian: the length of the header.
2. The header, JSON: `{"files": [{"sha": "…", "size": 520}]}`.
3. The bytes of each file of the header, one after the other.

There is no base64. The format is in `packages/shared/src/batch.ts`.

While the cached tree of the mount is that of the last known working copy, a read of blobs
(this route and `GET /mounts/{id}/blob/{sha}`) uses no lock of the repo and no fetch. Git can
read objects while a different process writes. Thus a download does not wait while the service
stores a file of a different device, pushes or fetches. A sha that the cached tree does not
contain goes through the full check.

## How the service commits

The changes of a device go into the working copy of the repo. The service uses the steps below without the push. A save also pushes ([Working copy and Save](working-copy.md)).

1. Add the path prefix of the share to each path, and get the lock of the repo. Only one commit for each repo runs at a time.
2. Run `git fetch`. Then make sure that each `sha` is the current blob at its path, and that a `create` path is free. If not, return `409` with the paths. The plugin then syncs again.
3. Build the commit without a working tree. Git runs with `GIT_LITERAL_PATHSPECS=1`. Thus a note with the name `:idea.md` or `[draft] *.md` is that file, and never a pathspec.
   1. Run `git hash-object -w` for new content. An uploaded file is already in the clone.
   2. Read a temporary index (`GIT_INDEX_FILE`) from the head, and change it with `git update-index`.
   3. Run `git write-tree` and `git commit-tree`.
4. Set the author to the name and email of the user who edited. Set the committer to `Vault Collab <noreply@<service host>>`. An example of the message is `Anna: 4 files via Vault Collab`.
5. Push with the credential of the repo, never with force. If the host rejects the push because of a different push, go back to step 2, a maximum of three times. If the branch did not move after a rejection, the host has a different reason, for example a protected branch or a file above its limit. The answer is then `502 push_rejected` with the text of the host. `state_detail` of the repo keeps this text until the next successful save. A recipient does not see it.
6. Store the new head in `known_head`, update `size_bytes`, and return the head.

**Names in Unicode.** One name can have more than one form in Unicode. The devices use only NFC, but a different Git client can push a name in NFD, for example from an old Mac. `BareRepo` gives each path in NFC (`path`), together with the form that Git has (`gitPath`). A change to an existing file keeps its form in Git, and a new file goes into the existing folder, in the form that this folder has. If Git has two forms of one name, the tree contains the path two times. The rule for names with a different letter case then applies ([Rules for edge cases](sync.md#rules-for-edge-cases)).

**Many paths.** A system has a limit for the arguments of a process. Thus the service gives a long list of paths never to `git ls-tree`. It reads the full tree and selects the paths from it.

The plugin sends a maximum of 50 changes or 8 MiB of inline content in one request. It divides larger change sets into more than one request. A file larger than 1 MiB goes as an upload, which does not count in these two limits. The service gives these limits in `GET /me` as `limits` (`max_commit_bytes`, `max_inline_bytes`, `max_piece_bytes`, `max_changes_per_commit`, `max_file_bytes`), and the plugin uses them.

## Fetching

The service fetches before tree reads, a maximum of one time in 60 seconds for each repo (`VAULT_COLLAB_FETCH_INTERVAL_MS`), and before each save. Thus a push from a different Git client shows at the next sync, as all other remote changes. The service does not fetch while no device asks. If the devices are idle and there is no open live note, the next request is their 5-minute sync. If **Sync now** runs before the end of the interval, the answer comes from the last fetch.

After each fetch, the service records the packed size from `git count-objects -v`. The blob check ([Access rules](security.md), step 5) uses the subtree that the tree read listed at the same head. Thus the blob reads of a sync list the tree one time for each head, and not one time for each file.
