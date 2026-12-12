# Large files in pieces: implementation plan

The steps to send and download large files a few MiB at a time, in order, each one committed
with its tests before the next. Written on 2026-12-12 against the code at `7fa7b1e`, and built the
same day: steps 1 to 7 are done, and part of the check on the devices. How it works
now is under *Large files* in the [design doc](design.md#service-api).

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

- **Large means more than one piece.** Such a file is never merged, so it needs no base content
  and never has to be in memory beside another version. Smaller files are downloaded whole.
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
replaces `POST /mounts/{id}/blobs`. A file between 1 and 4 MiB uses it too.

| Answer | When | The plugin |
| --- | --- | --- |
| `200 {"received": n}` | the piece is stored, more are missing | sends the piece at `n` |
| `201 {"sha", "size"}` | that was the last one, and the sha is right | names the sha in its change |
| `409 upload_offset {"received": n}` | the service holds more or less than `offset` | goes on at `n`: how a transfer resumes, and how a lost answer is made good |
| `409 upload_mismatch` | the whole has another sha; the service drops it | leaves the change to the next sync: the file changed meanwhile |
| `413 file_too_large` | `size` is above the maximum | skips such files before it sends them |
| `413 piece_too_large` | the piece has more than 4 MiB, or goes past `size` | never sends one |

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

**3. The service takes and gives pieces** (`M`, done: `uploads.ts`, `routes/mounts.ts`,
`git/repo.ts`, tests in `uploads.test.ts`)

As planned, and found on the way:

- An answer that does not want the piece has to read it to its end first, or the connection is
  cut and the device sees a network error in place of "go on at 8 MiB".
- The routes a peer's users may call are a list in `app.ts`, which needed the new one.
- A piece takes nobody's access away, so it does not make the service check every live
  connection again, as other requests that change something do.

**4. The plugin sends in pieces** (`M`, done: `sync/engine.ts`, `api.ts`)

As planned. Small changes go first, except for deletions: sent alone, they may empty a shared
folder, which the service refuses, and the sync would never get past that.

**5. The plugin downloads in pieces** (`! M`, done: `sync/incoming.ts`, tests in
`incoming.test.ts`, which stop a sync after each of its writes)

`!` because half a file taken for an edit would go to every device, and a file missing for a
moment would be deleted on all of them. As planned, with these changes:

- Each mount has its own folder for downloads, and the note holds the path inside the mount: the
  folder in the vault may have another name by the next start.
- The base is on disk before the note goes. Later, and a version that came meanwhile would make a
  conflict copy of a file nobody edited.
- The old file may still lie aside when a stop came right after the note went. It has to go
  before the next move, or every later sync fails; the tests found that.
- Obsidian may report the moves as renames: those in the plugin's state folder are not recorded.

**6. The other places that hold a file whole** (`S`, done: `review.ts`, `obsidian/conflict-view.ts`)

**Show unsaved changes** read both versions of any file, a video too, to show two sizes. The
service now tells the sizes, and only text and pictures up to 16 MiB are read. **Show conflicts**
reads large files only when they have the same size, and gives the copy the original's name
instead of writing it through memory.

**7. Show that something is going on** (`S`, done: `status.ts`, `obsidian/syncing.ts`,
`obsidian/open-tabs.ts`)

**Checked in desktop Obsidian** on 2026-12-12 against a service on the same Mac: 100 MiB replaced
while its tab was open, a conflict of 60 and 50 MB resolved to the copy, and Obsidian killed at 44
of 180 MiB, which fetched the other 34 pieces at the next start.

**8. Documents and release** (`S`)

- The design doc: Large files, the endpoints, Sync algorithm, Memory. The user guide: what a
  large file does on a phone. The READMEs, here and of the role: the warning goes.
- Plugin and service go out together, as Upgrades rules: an older plugin can't send a file
  above 1 MiB to the new service. **Peered services are upgraded together**, since a device
  sends to the service the folder is at.

## Order, sizes and checks

**On the devices**, plugin 0.10.0 with the service on `fiddler`, its maximum raised for it:

| Do | Expect | |
| --- | --- | --- |
| Add 100 MiB on the Android phone | It arrives on the Mac with the same sha | **works**, 2026-12-12: sent in 43 s, 18 of them storing it after the last piece |
| The same file, on the iPad | It arrives | **works**, 2026-12-12, at the same time as on the Mac, 52 s for both |
| 100 and 50 MiB from another device | They arrive on the Android phone | **works**, 2026-12-12: in 26 and 11 s, after a move of both to another folder |
| Add 250 MiB on the Android phone | It arrives on the Mac and the iPad with the same sha | **works**, 2026-12-12: sent in 2 minutes, 55 s of them storing it after the last piece; taken by both at once in 4 and a half |
| Add 100 MiB on the iPad | It arrives on the Mac | left |
| Close Obsidian on the phone halfway, both ways | The next start goes on where it stopped | left; works on the Mac |
| Type in a note on the phone before a large file goes out | The note arrives first | left |
| Replace the 100 MiB file on the Mac, and close the phone's Obsidian as it arrives | The phone has the old or the new one, and the Mac never loses it | left |
| A large file in a folder from a peer | It arrives | left |

## Decided against

| Instead | Why not |
| --- | --- |
| `fetch` from the plugin straight to the service, which streams without `requestUrl` | The service would have to allow other origins, and it goes on the public internet. iOS may refuse plain HTTP on the LAN. It helps downloads only |
| A standard for resumable uploads, such as tus | Ids, headers and a library for what the sha gives us |
| The `Range` header for downloads | Query parameters match the upload and pass any proxy and WebView as they are |
| A copy of each blob on the service's disk, to seek in | More state to clean up, for seconds saved below 100 MB |
| Writing pieces straight to the file's place in the vault | A sync or Obsidian would see half a file |

## Open questions

- How long does `requestUrl` wait for the last piece's answer, while the service stores the file?
  Android waited 55 s for 250 MiB on `fiddler`. If it gives up on a larger one, the last piece
  answers `received`, and the plugin asks again until the file is stored.
- Should the plugin stop a large transfer between two pieces when a note has changed? It could,
  since every transfer resumes. Not planned until it is missed.
