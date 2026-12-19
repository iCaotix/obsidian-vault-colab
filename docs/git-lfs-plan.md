# Git LFS per repo: plan

**Built:** the service. Trees, diffs and blob reads show the content of a pointer. A change to an LFS path becomes an object and its pointer. A push uploads the objects first, and a fetch gets them (`src/lfs.ts`, `src/git/lfs.ts`, table `lfs_blobs`). If the service cannot get an object, the devices get the pointer file, and the state detail of the repo gives its name. `PATCH /repos/{id}` with `lfs_types` sets the types and moves the files, and `RepoInfo.lfs` shows the state. **Use Git LFS** in **Manage this vault's repo** has the switch and the types, and the list of repos in the admin page shows them. **Show unsaved changes** marks the files that moved, without a diff. **Not built:** the test against Gitea and GitHub, which needs a host with TLS.

If a vault contains large pictures, PDFs, audio or video, its repo can keep them in Git LFS. Thus the repo stays small, and the file limits of its host do not apply. Other repos keep usual Git.

**One setting.** An owner sets **Use Git LFS** to on for a repo in **Manage this vault's repo**, and selects the file types for LFS. The service does all the other work: `.gitattributes`, the pointers, and the upload and download of objects. Devices see no difference. They send and get the content of a file, with the sha that this content has as a usual blob. Thus the sync protocol of the plugin does not change. Shares, federation and live editing also do not change.

**File types.** A list of extensions. When LFS is set to on, the list contains `png jpg jpeg gif webp heic pdf mp3 m4a wav ogg flac mp4 mov webm mkv zip`. The owner removes or adds types. The service rejects `md`, `canvas` and `base`, because it merges these files and edits notes live. The types use the name and not the size. The reason is that all Git clients apply `.gitattributes`, and `.gitattributes` matches paths.

**Where the setting lives.** The setting is in the repo, not in the database. The types are the lines `*.<ext> filter=lfs diff=lfs merge=lfs -text` in the root `.gitattributes` of the repo, which `git lfs` on each computer also reads. The service writes only those lines and does not change other lines. It applies and shows LFS lines from a different source, for example a folder pattern, but does not edit them. `git check-attr --source=<commit> filter`, with the working copy, tells if a path goes to LFS. LFS is on for a repo when that `.gitattributes` has an LFS line or the working copy contains an LFS pointer.

**Turning it on** is always permitted:

1. The service makes sure that the host has LFS, with a batch request for an object that does not exist. A Gitea can have LFS set to off, or a credential can have no access to LFS. Then the setting stays off and shows the answer of the host (`502 lfs_unsupported`).
2. The service changes the working copy, as one unsaved change by the owner. `.gitattributes` gets the lines. The service uploads the object of each file of those types, and then replaces the file with its pointer. **Show unsaved changes** lists these files as moved to LFS, without a diff.
3. The next save commits all of this to the branch, as for all other changes.

The service does not rewrite the history. The files stay in the commits that already contain them. Thus the repo does not become smaller, but no new version of them goes into usual Git.

**Changing the types.** When a type is added, its files move into LFS, as in step 2. When a type is removed, its files move back into usual Git. All the LFS files that the service wrote are below the maximum file size, but a file from a different Git client can be larger. While a file of the type is larger than the maximum, the service rejects the removal of the type (`409 lfs_too_large`). It gives the name of the file.

**Turning it off** is permitted only when the working copy contains no LFS pointers. If there are some, the answer is `409 lfs_in_use` with the number of files, and the switch shows the reason. The owner must first remove the types, which moves the files back, or delete the files. When LFS is set to off, the service removes the LFS lines from `.gitattributes`. If a repo already has LFS lines or pointers when it is connected, LFS is on from its first verify, with the types from `.gitattributes`.

**What the service does.**

- **Objects** are in the clone, at `clones/<repo id>.git/lfs/objects/<aa>/<bb>/<oid>`, the same layout as that of `git lfs`. After each fetch, the service downloads the objects of the branch head and the working copy, and never those that are only in the history. It does not delete objects at this time.
- **Pointers stay on the service.** A table `lfs_blobs` connects the sha of each pointer blob to the sha, the size and the LFS oid of its content. All the tree, diff and blob answers show a pointer entry as its content: the sha and the size of the content, and the bytes of the object for a blob read. The expected shas in the changes of a device have the same form. The service hashes the change of a device to an LFS path, stores it as an object, and puts its pointer in the tree. A new schema version adds the table.
- **Never a pointer without its object.** Before each push, the service uploads all the objects of the new pointers in the pushed commit. This applies to the branch at a save and to the backup ref of the working copy. If an upload is not successful, the service pushes nothing, and the save shows the message of the host. If a different Git client did not upload an object, the service cannot fetch it. Devices do not get that file, and the state detail of the repo gives its name.
- **The service uses the LFS batch API directly**, with `fetch` and the basic transfer, and not through the `git-lfs` binary. There are three reasons:
    - The token goes only to the host of the repo. A batch answer can point to a storage host, and `http.extraHeader` sends the token there.
    - All the URLs in a batch answer go through the check of private addresses, without redirects.
    - Objects stream to the disk and from it.
- **Endpoints.** With HTTPS, the endpoint is the repo URL with `.git/info/lfs` at the end (or only `/info/lfs` if the URL already ends in `.git`), with the token of the repo. With SSH, `ssh <host> git-lfs-authenticate <path> upload|download` with the deploy key answers the endpoint and its header. GitHub, GitLab, Gitea and Forgejo have the two methods. A `.lfsconfig` with a different LFS server is not supported. If there is one, the service does not set LFS to on.
- **Size.** The size of the clone and its size alert include the LFS objects. The owner must monitor the limits of the host for LFS storage and bandwidth. The service downloads each object only one time.

**The maximum file size stays.** `VAULT_COLAB_MAX_FILE_MB` also applies to LFS files. The memory of the service does not increase with the size of a file ([Large files](design/large-files.md)). Thus a larger maximum for LFS repos depends on the devices and on the LFS limits of the host. The devices have a file fully in memory while they send it.

**API.** `PATCH /repos/{id}` accepts `lfs_types`: a list of extensions, or `null` to set LFS to off. `RepoInfo` gets `lfs`. It is `null` when LFS is off. If not, it contains the types, the other LFS patterns, and the number of files in LFS and their size. The list of repos in the admin page shows the same data.

**Testing.** The tests use Gitea with its LFS server on. The smart HTTP server of Git has no LFS. Thus the HTTPS tests add a small LFS server. Before a release, test GitHub on a temporary repo, with a deploy key and with a fine-grained token.
