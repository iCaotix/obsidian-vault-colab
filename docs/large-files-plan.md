# Large files in pieces: implementation plan

The steps to send and download large files a few MiB at a time, in order, each one committed
with its tests before the next. Written on 2026-12-12 against the code at `7fa7b1e`. Step 1 is
done, nothing else is built yet. It replaces the raw upload described under *Large files* in the
[design doc](design.md#service-api), which takes the built parts over as they land.

**Contents**

- [Why](#why)
- [The design in short](#the-design-in-short)
- [The protocol](#the-protocol)
- [Steps](#steps)
- [Order, sizes and checks](#order-sizes-and-checks)
- [Decided against](#decided-against)
- [Open questions](#open-questions)

## Why

The service streams a large file, but the plugin holds it whole, and Obsidian's `requestUrl`
adds copies of its own. An Android app may use 256 MB.

Tried on 2026-12-12 with the plugin of step 1, on a Galaxy S23 (Android 17), an iPad and a Mac:

| In one go | Android | iPad | Mac |
| --- | --- | --- | --- |
| Send 16 / 50 / 100 MiB | works / works / **crashes** | works / **crashes** / out of memory | works |
| Download 16 / 50 / 100 MiB | works / **crashes** / **crashes** | works | works |
| Read 100 MiB whole and hash it | works, 0.8 s | works, 0.4 s | works |
| Write 100 MiB in pieces | works, 4 s | works, 5 s | works |
| Read 100 MiB as a stream | works, 1,477 chunks | works, but in one chunk | works, 51 chunks |
| **Send 100 MiB in pieces of 4** | **works, 11 s** | **works, 8 s** | works |
| **Download 100 MiB in pieces of 4 and write them** | **works, 23 s** | **works, 12 s** | works |

So only `requestUrl` is in the way, each system in its own direction. Reading, hashing and
writing are not: the phone that crashed at every start did so while sending.

**Goal:** a file of 100 MiB goes both ways on an Android phone and an iPad. That is also the most
GitHub takes without Git LFS. The plugin still holds the file whole while it reads it.

**Not part of it:** skipping a file that crashed Obsidian (ruled out on 2026-12-12), syncing
other files while a large one is under way, and showing a large video in Obsidian, which is
Obsidian's own business.

## The design in short

- **Large means above 5 MiB**, the size above which the engine already keeps no base content
  (`MAX_BASE_BYTES`). So a file that can be merged is never large, and merging stays as it is.
  Smaller files are read and downloaded whole, as today.
- **A piece is 4 MiB**, both ways. Pieces of 16 download 100 MiB only 2 s sooner on both
  devices, for four times the memory and a progress that moves in jumps. 100 MiB are 25
  requests, far below the 600 a minute a user has.
- **The sha names the transfer**, both ways. The scan has hashed the file before it is sent,
  and the tree names the sha of a file to download. So there are no transfer ids, and one that
  broke off goes on where it stopped, also after Obsidian was closed.
- **Nothing counts until the whole sha is right.** The service checks it before a change can
  name the upload, the plugin before a download leaves its state folder.
- **One way for all platforms.** Desktop gains nothing, but a second path would be tested less.

## The protocol

### Sending

`POST /mounts/{id}/blobs/{sha}?size=<whole>&offset=<n>`, the piece as the raw body. It
replaces `POST /mounts/{id}/blobs`. A file between 1 and 5 MiB uses it too.

| Answer | When | The plugin |
| --- | --- | --- |
| `200 {"received": n}` | the piece is stored, more are missing | sends the piece at `n` |
| `201 {"sha", "size"}` | that was the last one, and the sha is right | names the sha in its change |
| `409 upload_offset {"received": n}` | the service holds more or less than `offset` | goes on at `n`: how a transfer resumes, and how a lost answer is made good |
| `409 upload_mismatch` | the whole has another sha; the service drops it | leaves the change to the next sync: the file changed meanwhile |
| `413 file_too_large` | `size` is above the maximum, or the pieces go past `size` | skips the file |

- **Only one's own upload**, as today: what the service holds is keyed by user, repo and sha.
  It never answers `201` because the clone has the blob already. That would tell a recipient
  what is in the repo outside their folder, and let them copy it in.
- **A transfer nobody goes on with** ends an hour after its last piece, as a finished one does.
  A restart of the service drops all of them, and the plugin starts over at `received: 0`.
- **Two devices of one user sending the same file** add to the same transfer. The second gets
  `upload_offset` and goes on from there. One piece per transfer is written at a time.

### Downloading

`GET /mounts/{id}/blob/{sha}?offset=<n>&length=<n>` answers that part, with the same checks as
the whole blob. Without the two, it answers the whole, as today. The size is in the tree.

A sha that leaves the working copy halfway answers `404 blob_not_in_mount`, which the engine
handles already: the file is skipped, and the run starts over with a new tree.

## Steps

**1. Find out what the phone can do** (`S`, needs the owner's Android phone; an iPhone after)

A throwaway plugin in `packages/plugin/scripts/spike-large/`, as `spike-gitea` was for Git;
built on 2026-12-12 and run on desktop, where every test passes. `npm run spike:large -- <vault
folder>` builds it, puts it into a vault on this Mac, from where Vault Colab takes it to the
phone, and then waits: the phone sends and downloads test data there, and its results go to
`dev/spike-large/`. It writes down which test runs before it starts, so one that closes Obsidian
names itself, and the next run goes on after it. Its large files lie in Vault Colab's `state/`,
which never syncs, and go at the end.

| Test | What depends on it |
| --- | --- |
| `readBinary` of 50 and 100 MB, then `gitBlobSha` | Which part crashed |
| `fetch(adapter.getResourcePath(path))`, read as a stream, 100 and 500 MB | Reading in pieces at all |
| The same for a file in a hidden folder | Checking a download before it is moved |
| `appendBinary`, 25 times 4 MiB, then size and sha | Writing in pieces. A user [saw](https://forum.obsidian.md/t/obsidian-mobile-android-adapter-writebinary-on-large-files-never-resolves-and-repeatedly-appends-data/108554) `writeBinary` repeat 50 MB without end on 1.10.5 |
| `rename` from the plugin's state folder into the vault | Moving a download into place, and whether Obsidian notices the new file |
| `requestUrl` sending 4, 8 and 16 MiB | The size of a piece |

**Found**, beside the table under [Why](#why):

- **Never ask for a range of a local file.** The iPad answers with the file's start instead,
  and status `200`.
- `rename` from the plugin's folder into the vault works everywhere, and Obsidian notices the
  file: within 0.1 s on Android and the Mac, 0.8 s on the iPad. It refuses to replace a file.
- A tab that shows the old file goes empty when the file is moved away and a new one comes,
  on all three.
- Many pieces in a row stay within memory, and the last takes no longer than the first. Android
  downloads at about 6 MiB/s and the iPad at 15; a single slow download of 4 MiB in the first
  run did not come back.

**2. A hash that takes pieces:** left out since step 1. All three devices read and hashed
100 MiB whole. It comes back with reading as a stream, should files above 100 MiB, or phones
with less memory, need it: `sha1` of `@noble/hashes` took 0.2 to 0.5 s for 100 MiB on them.

**3. The service takes and gives pieces** (`M`, `uploads.ts`, `routes/mounts.ts`, `git/repo.ts`)

- `LIMITS.pieceBytes` (4 MiB), reported in `/me` as `max_piece_bytes`. A larger body is
  refused as it streams in, as `receive` does today.
- `Uploads` keeps open transfers beside the finished ones: the file under `uploads/`, its size,
  and a lock. The last piece runs `storeFile` and compares the sha.
- A piece that breaks off halfway is cut back to the length before it, so `received` is true.
- A timer drops transfers past their hour. Today only a restart or the next upload cleans up,
  and an unfinished file can be large.
- `streamBlob(sha, offset, length)` skips in git's output and ends git after the piece. Git
  cannot seek, so a later piece reads what comes before it again. On `fiddler`, git reads
  50 MiB in 0.2 s: all pieces of 100 MB cost about 5 s of work, of 500 MB about 2 minutes. That
  is fine below GitHub's 100 MiB, and Git LFS objects will be files the service can seek in.
- `isUpload` in `http/context.ts` matches the new path, or the 64 KB limit refuses every piece.
- **Tests** in `uploads.test.ts`: in order, resumed, a lost answer, a broken piece, the wrong
  sha, past the size, above the maximum, expired, two devices at once, read-only. Someone
  else's transfer and a blob that is only in the clone are not usable. For reads: first,
  middle and last piece, past the end, outside the mount.

**4. The plugin sends in pieces** (`M`, `sync/engine.ts`, `api.ts`, `obsidian/adapters.ts`)

- The file is read whole, as today, and sent in slices.
- `scan` remembers the sha of one that is not in the base
  yet, by path, size and time, so a file waiting to be sent is not hashed again at every sync.
- `SyncApi.send(mount, sha, size, open)` replaces `upload`: it follows the answers above, and
  tries a piece three times before the sync fails. The next sync resumes.
- `Services` passes it on to the service of a peer's folder, as it does `upload`.
- `push` sends small changes first and each large file after them, in a request of its own, so
  notes do not wait for a video.
- **Tests:** no request carries more than a piece. A file that changes halfway, a service that restarts, an app that closes.

**5. The plugin downloads in pieces** (`! M`, `sync/engine.ts`, `obsidian/adapters.ts`)

`!` because half a file taken for an edit would go to every device, and a file missing for a
moment would be deleted on all of them.

- Pieces go into `state/incoming/<sha>`, which never syncs, with `appendBinary`. The file's
  size is the offset to resume at.
- When it is complete, its sha is computed **from disk**, read whole, which also catches a write that went
  wrong. A wrong one is deleted, and the file starts over once; then the sync reports it.
- **Moving it into place.** `rename` does not replace a file, so an update has a moment
  without one. In this order:
    1. write `state/incoming/<sha>.json`: mount, path and sha;
    2. `mustBeUnchanged`, as before every write;
    3. move the old file to `state/incoming/<sha>.old`;
    4. move the new one to its path, and record the base;
    5. delete the `.old` file and the note.
- **Before every scan**, a note left over is finished first, or the scan would see a deleted
  file:

  | Found | Then |
  | --- | --- |
  | nothing at the path, the new file waiting | move it there |
  | nothing at the path, only the `.old` file | move that back |
  | a file at the path | delete the note and the `.old` file |

- **Conflict copies** of large files: `adapter.copy` for the local version, and the remote one
  as above. A large text file then always gets one. Until now, two new versions of it without
  a base went through the merge first.
- What nobody wants any more, a sha in no tree, is deleted from `state/incoming/` at the end of
  a sync.
- **Tests:** stop after each of the five steps and sync again: the file is there, whole, and
  no other device loses it. On memory and on disk.

**6. The other places that hold a file whole** (`S`)

- **Show unsaved changes** reads both versions of a picture: above 20 MiB, show the sizes.
- **Show conflicts** reads both files, and writes one over the other: for large ones, compare
  size and sha, and move the file as in step 5.

**7. Show that something is going on** (`S`)

The status bar says `sending talk.mp4, 40%` instead of `syncing vault…`. A phone has no status
bar: a notice that stays and counts, for a large file only. The parked *Progress of a long
sync* then only lacks the count of files.

**8. Documents and release** (`S`)

- The design doc: Large files, the endpoints, Sync algorithm, Memory. The user guide: what a
  large file does on a phone. The READMEs, here and of the role: the warning goes.
- Plugin and service go out together, as Upgrades rules: an older plugin can't send a file
  above 1 MiB to the new service. **Peered services are upgraded together**, since a device
  sends to the service the folder is at.

## Order, sizes and checks

Step 1 showed that the rest is worth it. Step 3 removes the old upload, so 3 and 4 are released
together. Step 5 can follow on its own, but Android needs it most. About four days in all.

**On the devices at the end**, in a throwaway vault and repo:

| Do | Expect |
| --- | --- |
| Add 100 MB on the Android phone | It arrives on the Mac with the same sha |
| Add 100 MB on the Mac | It arrives on the phone, and opens |
| Close Obsidian on the phone halfway, both ways | The next start goes on where it stopped |
| Type in a note on the phone before a large file goes out | The note arrives first |
| Replace the 100 MB file on the Mac, and close the phone's Obsidian as it arrives | The phone has the old or the new one, and the Mac never loses it |
| The same on an iPhone, and in a folder from a peer | The same |

## Decided against

| Instead | Why not |
| --- | --- |
| `fetch` from the plugin straight to the service, which streams without `requestUrl` | The service would have to allow other origins, and it goes on the public internet. iOS may refuse plain HTTP on the LAN. It helps downloads only |
| A standard for resumable uploads, such as tus | Ids, headers and a library for what the sha gives us |
| The `Range` header for downloads | Query parameters match the upload and pass any proxy and WebView as they are |
| A copy of each blob on the service's disk, to seek in | More state to clean up, for seconds saved below 100 MB |
| Writing pieces straight to the file's place in the vault | A sync or Obsidian would see half a file |

## Open questions

- A tab that shows the old file goes empty when an update moves it away (step 1). Open the new
  file in that tab afterwards, or find a way without the gap?
- How long does storing 500 MB take on `fiddler`, and does `requestUrl` wait that long for the
  last piece's answer? Hashing 50 MiB took it under a second, without storing. If it is too
  slow, the last piece answers `received`, and the plugin asks again until it is stored.
- Should the plugin stop a large transfer between two pieces when a note has changed? It could,
  since every transfer resumes. Not planned until it is missed.
