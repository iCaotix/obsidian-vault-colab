# Large files in pieces: implementation plan

This document contains the steps to send and download large files in pieces of some MiB, in
sequence. Each step was committed with its tests before the next step. The plan was written on
2026-12-12 against the code at `7fa7b1e`, and built on the same day. Steps 1 to 7 are done, and also
some of the tests on the devices. The current operation is under *Large files* in the [design
doc](design.md#service-api).

**Contents**

- [Why](#why)
- [The design in short](#the-design-in-short)
- [The protocol](#the-protocol)
- [Steps](#steps)
- [Order, sizes and checks](#order-sizes-and-checks)
- [Decided against](#decided-against)
- [Open questions](#open-questions)

## Why

The service streams a large file. But the plugin has the full file in memory, and `requestUrl` of
Obsidian makes more copies. An Android app can use 256 MB.

The plugin of step 1 gave these results on 2026-12-12, on a Galaxy S23 (Android 17), an iPad and a
Mac:

| In one step | Android | iPad | Mac |
| --- | --- | --- | --- |
| Send 16 / 50 / 100 MiB | OK / OK / **crash** | OK / **crash** / out of memory | OK |
| Download 16 / 50 / 100 MiB | OK / **crash** / **crash** | OK | OK |
| Read 100 MiB fully and hash it | OK, 0.8 s | OK, 0.4 s | OK |
| Write 100 MiB in pieces | OK, 4 s | OK, 5 s | OK |
| Read 100 MiB as a stream | OK, 1,477 parts | OK, but in one part | OK, 51 parts |
| **Send 100 MiB in pieces of 4** | **OK, 11 s** | **OK, 8 s** | OK |
| **Download 100 MiB in pieces of 4 and write them** | **OK, 23 s** | **OK, 12 s** | OK |

Thus only `requestUrl` causes the problem, in a different direction on each system. The read, the hash
and the write of a file cause no problem. The phone that crashed at each start crashed while it sent a
file.

**Goal:** a file of 100 MiB goes in the two directions on an Android phone and on an iPad. This is also
the maximum size on GitHub without Git LFS. The plugin still has the full file in memory while it reads
the file.

**Not included:**

- a function that skips a file that crashed Obsidian (rejected on 2026-12-12)
- the sync of other files during the transfer of a large one
- the display of a large video in Obsidian, because Obsidian controls this

## The design in short

- **Large means more than one piece.** The sync never merges such a file. Thus it has no base content,
  and it is never in memory together with a second version. Smaller files are downloaded in one
  request.
- **A piece is 4 MiB** in the two directions. With pieces of 16 MiB, a download of 100 MiB is only 2 s
  shorter on the two devices. It uses four times the memory, and the progress moves in large steps.
  100 MiB are 25 requests. The limit for a user is 600 requests in one minute.
- **The sha identifies the transfer** in the two directions. The scan already hashed a file before the
  plugin sends it. The tree contains the sha of a file to download. Thus there are no transfer ids. An
  interrupted transfer continues where it stopped, also after Obsidian was closed.
- **A file is valid only when the full sha is correct.** The service makes sure of this before a change
  can use the upload. The plugin makes sure of this before a download leaves its state folder.
- **All platforms use the same method.** It has no advantage on desktop, but a second method gets fewer
  tests.

## The protocol

### Sending

`POST /mounts/{id}/blobs/{sha}?size=<total>&offset=<n>`, with the piece as the raw body. It replaces
`POST /mounts/{id}/blobs`. A file between 1 MiB and 4 MiB also uses it.

| Answer | Condition | The plugin |
| --- | --- | --- |
| `200 {"received": n}` | The piece is stored, and more pieces are missing | sends the piece at `n` |
| `201 {"sha", "size"}` | This was the last piece, and the sha is correct | puts the sha in its change |
| `409 upload_offset {"received": n}` | The service has more or less data than `offset` | continues at `n`. A transfer continues in this way after an interruption or a lost answer |
| `409 upload_mismatch` | The full file has a different sha, and the service deletes it | leaves the change for the next sync, because the file changed during the transfer |
| `413 file_too_large` | `size` is above the maximum | skips such files before it sends them |
| `413 piece_too_large` | The piece has more than 4 MiB, or ends after `size` | never sends such a piece |

- **Only the user's own upload**, as before. The key of the stored data is the user, the repo and the
  sha. The service never answers `201` because the clone already has the blob. With that answer, a
  recipient can find the contents of the repo outside their folder, and can copy them into it.
- **A transfer that no device continues** ends one hour after its last piece, the same as a complete
  one. A restart of the service deletes all the transfers. The plugin then starts again at `received:
  0`.
- **Two devices of one user that send the same file** add to the same transfer. The second device gets
  `upload_offset` and continues from there. The service writes only one piece of each transfer at a
  time.

### Downloading

`GET /mounts/{id}/blob/{sha}?offset=<n>&length=<n>` answers that part, with the same checks as for the
full blob. Without the two parameters, it answers the full blob, as before. The size is in the tree.

If the working copy loses a sha during a download, the answer is `404 blob_not_in_mount`. The engine
already handles this: it skips the file and starts the run again with a new tree.

## Steps

**1. Find out what the phone can do** (`S`, with the owner's Android phone, and later an iPhone)

This is a temporary plugin in `packages/plugin/scripts/spike-large/`, the same as `spike-gitea` was for
Git. It was built on 2026-12-12. On desktop, all the tests are successful.

`npm run spike:large -- <vault folder>` builds the plugin and puts it into a vault on this Mac. Vault
Colab then syncs it to the phone. The command waits while the phone sends and downloads test data. The
results go to `dev/spike-large/`.

The plugin records the name of each test before the test starts. Thus, if a test closes Obsidian, its
name is known, and the next run continues after it. The large files are in `state/` of Vault Colab,
which never syncs. The plugin deletes them at the end.

| Test | Why it is necessary |
| --- | --- |
| `readBinary` of 50 and 100 MB, then `gitBlobSha` | To find the part that crashed |
| `fetch(adapter.getResourcePath(path))`, read as a stream, 100 and 500 MB | To find if a read in pieces is possible |
| The same for a file in a hidden folder | To verify a download before the move |
| `appendBinary`, 25 times 4 MiB, then the size and the sha | For a write in pieces. A user [saw](https://forum.obsidian.md/t/obsidian-mobile-android-adapter-writebinary-on-large-files-never-resolves-and-repeatedly-appends-data/108554) that `writeBinary` wrote 50 MB again and again on 1.10.5 |
| `rename` from the state folder of the plugin into the vault | To move a download to its path, and to find if Obsidian sees the new file |
| `requestUrl` that sends 4, 8 and 16 MiB | To find the size of a piece |

**Results**, in addition to the table under [Why](#why):

- **Never ask for a range of a local file.** The iPad answers with the start of the file and the status
  `200`.
- `rename` from the folder of the plugin into the vault is successful on all the devices. Obsidian sees
  the file in 0.1 s on Android and on the Mac, and in 0.8 s on the iPad. `rename` does not replace a
  file.
- If a tab shows the old file, the tab becomes empty when the file moves away and a new one comes. This
  occurs on all three devices.
- Many pieces one after the other do not use more memory, and the last piece is as fast as the first.
  Android downloads at approximately 6 MiB/s, and the iPad at 15 MiB/s. One slow download of 4 MiB in
  the first run did not occur again.

**2. A hash that takes pieces:** not included after step 1. All three devices read and hashed 100 MiB
in one step. This step is necessary together with a read as a stream, for files above 100 MiB or for
phones with less memory. `sha1` of `@noble/hashes` took 0.2 s to 0.5 s for 100 MiB on these devices.

**3. The service takes and gives pieces** (`M`, done: `uploads.ts`, `routes/mounts.ts`, `git/repo.ts`,
tests in `uploads.test.ts`)

This agrees with the plan. These results came during the work:

- If the service does not use a piece, it must still read the piece to its end before it answers. If
  not, the connection closes, and the device sees a network error and not "continue at 8 MiB".
- The routes that the users of a peer can call are in a list in `app.ts`. The new route must be in that
  list.
- A piece does not remove access. Thus the service does not examine all the live connections again, as it
  does for other requests that change data.

**4. The plugin sends in pieces** (`M`, done: `sync/engine.ts`, `api.ts`)

This agrees with the plan. Small changes go first, but not deletions. If the sync sends only deletions,
they can make a shared folder empty. The service rejects this, and the sync then always stops there.

**5. The plugin downloads in pieces** (`! M`, done: `sync/incoming.ts`, tests in `incoming.test.ts`,
which stop a sync after each of its writes)

The `!` is there because of two possible mistakes. An incomplete file that looks like an edit goes to all
the devices. A file that is missing for a moment is deleted on all the devices. This agrees with the
plan, with these changes:

- Each mount has its own folder for downloads. The move record contains the path in the mount, because
  the folder in the vault can have a different name at the next start.
- The base is on the disk before the move record is deleted. If it comes later, a version that comes at
  the same time makes a conflict copy of a file without edits.
- If a stop occurs immediately after the deletion of the move record, the old file can still be there.
  The code must remove it before the next move. If not, all later syncs stop with an error. The tests
  found this.
- Obsidian can report the moves as renames. The plugin does not record the renames in its state folder.

**6. The other places that hold a file whole** (`S`, done: `review.ts`, `obsidian/conflict-view.ts`)

**Show unsaved changes** read the two versions of each file, also of a video, to show two sizes. Now the
service gives the sizes. The plugin reads only text, and pictures up to 16 MiB. **Show conflicts** reads
large files only if they have the same size. It gives the copy the name of the original, and does not
write the file through memory.

**7. Show that something is going on** (`S`, done: `status.ts`, `obsidian/syncing.ts`,
`obsidian/open-tabs.ts`)

These tests were done **in desktop Obsidian** on 2026-12-12, with a service on the same Mac:

- 100 MiB were replaced while the tab of the file was open.
- A conflict of 60 MB and 50 MB was resolved to the copy.
- Obsidian was stopped at 44 of 180 MiB. At the next start, it fetched the other 34 pieces.

**8. Documents and release** (`S`)

- The design doc: Large files, the endpoints, Sync algorithm, Memory. The user guide: what a large file
  does on a phone. The READMEs, here and of the role: remove the warning.
- Release the plugin and the service together, as Upgrades tells. An older plugin cannot send a file
  above 1 MiB to the new service. **Upgrade peer services together**, because a device sends to the
  service that has the folder.

## Order, sizes and checks

**On the devices**, with plugin 0.10.0 and the service on `fiddler`, where the maximum was increased for
this:

| Do | Expected result | Status |
| --- | --- | --- |
| Add 100 MiB on the Android phone | The file comes to the Mac with the same sha | **OK**, 2026-12-12. The phone sent it in 43 s. For 18 s of this time, the service stored it after the last piece |
| The same file, on the iPad | The file comes | **OK**, 2026-12-12, at the same time as on the Mac, in 52 s for the two |
| 100 and 50 MiB from a different device | The files come to the Android phone | **OK**, 2026-12-12, in 26 s and 11 s, after a move of the two files to a different folder |
| Add 250 MiB on the Android phone | The file comes to the Mac and the iPad with the same sha | **OK**, 2026-12-12. The phone sent it in 2 minutes. For 55 s of this time, the service stored it after the last piece. The two devices received it at the same time in 4.5 minutes |
| Add 100 MiB on the iPad | The file comes to the Mac | not done |
| Close Obsidian on the phone during a transfer, in the two directions | The next start continues where it stopped | not done. OK on the Mac |
| Type in a note on the phone before a large file goes out | The note comes first | not done |
| Replace the 100 MiB file on the Mac. Close Obsidian on the phone when the file comes | The phone has the old file or the new file, and the Mac never loses the file | not done |
| A large file in a folder from a peer | The file comes | not done |

## Decided against

| Alternative | Reason against it |
| --- | --- |
| `fetch` from the plugin directly to the service, which streams without `requestUrl` | The service must then permit other origins, and it goes on the public internet. It is possible that iOS rejects plain HTTP on the LAN. It helps only for downloads |
| A standard for uploads that can continue, for example tus | It uses ids, headers and a library for a function that the sha already has |
| The `Range` header for downloads | Query parameters are the same as for the upload, and go through all proxies and WebViews without changes |
| A copy of each blob on the disk of the service, for a seek | More data to remove, and it saves only some seconds below 100 MB |
| A write of the pieces directly to the path of the file in the vault | A sync or Obsidian then sees an incomplete file |

## Open questions

- How long does `requestUrl` wait for the answer to the last piece, while the service stores the file?
  Android waited 55 s for 250 MiB on `fiddler`. If it stops for a larger file, the last piece can
  answer `received`. The plugin then asks again until the file is stored.
- Must the plugin stop a large transfer between two pieces when a note changed? This is possible,
  because each transfer can continue. There is no plan for this until it is necessary.
