# Large files

The new content of a change has one of two forms. It is inline as base64, or it is a `blob`: the sha of a file that the same user uploaded as raw bytes to the same repo in the last hour. With JSON and base64, the service has a file in memory more than one time. An upload is never fully in its memory.

The plugin uploads a file above 1 MiB (`max_inline_bytes`) in pieces of 4 MiB (`max_piece_bytes`). It downloads a file above 4 MiB in pieces of the same size. The reason is `requestUrl` of Obsidian. On phones and tablets, it uses all the memory at a size between 16 and 50 MiB in one request. The sha identifies the transfer in the two directions. Thus there are no transfer ids, and an interrupted transfer continues where it stopped.

- **Sending.** `POST /mounts/{id}/blobs/{sha}?size=&offset=` accepts a piece.
  - `200 {received}` asks for the next piece.
  - `201 {sha, size}` tells that the file is complete and that a change can use it.
  - `409 upload_offset` with `received` gives the position to continue. This occurs after an interruption, a restart of the service, or a lost answer. The service first reads the unused piece to its end. If not, the device sees a closed connection and not the answer.
  - `409 upload_mismatch` tells that the uploaded data has a different sha. The service deletes the data.
- **The sequence of changes.** The plugin hashes the file again before it sends it. If the file changed after the scan, it waits for the next sync. Small changes go first and large files after them. Thus a note does not wait for a video. Only deletions wait for the first large file. Without other changes, they can make a shared folder empty, and the service rejects this. Uploaded files do not count in the 8 MiB of a request (`max_commit_bytes`), only in its 50 changes. Thus 100 photos of 5 MiB go in two requests.
- **The service** adds the pieces to a file in `uploads/`, and removes the data of an incomplete piece. It stores the full file with `git hash-object -w <file>` and the lock of the repo. Git reads the file from the disk, which it does not do with stdin. An upload that no device continues or uses ends after one hour. A restart ends all uploads. If a body stops too early, the answer is `400 cut_off`, only for the access log. If a body has no progress, the answer is `408 upload_stalled`.
- **Only the user's own upload.** A change can use only a blob that its user uploaded, and never a blob that is only in the clone. Without this rule, a sha from a different source can copy a file from outside a shared folder into it. Thus the service also never tells that an upload is complete because the clone has the blob. If a change uses a blob that the service does not have, for example after a restart, the answer is `409 upload_missing`. The plugin then syncs again and uploads the file again.
- **Receiving.** `GET /mounts/{id}/blob/{sha}?offset=&length=` answers a part. Git cannot seek. Thus the service reads a blob from its start for each piece. This is a small quantity of work for 100 MiB, but minutes of work for 500 MiB. The pieces go into `state/incoming/<mount id>/<sha>`, which never syncs. A file moves into the vault only if it is complete and its data on the disk has the correct sha. The plugin downloads a damaged file one more time.
- **Taking its place** (`sync/incoming.ts`). `rename` of Obsidian does not replace a file. Thus the old file first moves to a different path, and its own path is empty for a moment. If Obsidian closes at that moment, the next scan finds a deletion and sends it to all devices. To prevent this, a move record in the same folder tells which move is in progress. It is there from before the first move until the new base is on the disk. Each sync first completes or undoes the moves in these records. Tests stop a sync after each of its steps. Tabs that showed the old file become empty, and the plugin opens the new file in them.
- **The plugin has a large file fully in memory** while it hashes or sends the file. For 100 MiB, this is possible on a phone. The plugin never merges a large file. It moves or copies the file on the disk and not through memory, for example for a conflict copy.
- **The answer to the last piece** comes after the service stored the file, with the lock of the upload. For 100 MiB, this takes 1.5 to 3.3 seconds in the container with one CPU of a Mac. On desktop, `requestUrl` waits at least 10 minutes for an answer. If a device stops to wait, it sends the last piece again. That request waits for the same lock and then gets `201`, because the service keeps a stored upload for one hour. If that also stops, the next sync gets `201` immediately.
- **During the transfer,** the status bar shows `sending talk.mp4, 40%`. A phone or tablet shows a notice.
- A user of a peer sends to the service that has the folder, through the federation session, as for all other changes.
- **Never ask for a range of a local file** through its resource path. Some devices answer with the start of the file.

These alternatives were rejected:

| Alternative | Reason against it |
| --- | --- |
| `fetch` from the plugin directly to the service, which streams without `requestUrl` | The service must then permit other origins, and it goes on the public internet. It is possible that iOS rejects plain HTTP on the LAN. It helps only for downloads |
| Larger pieces | They use more memory for almost the same speed, and the progress moves in large steps |
| A standard for uploads that can continue, for example tus | It uses ids, headers and a library for a function that the sha already has |
| The `Range` header for downloads | Query parameters are the same as for the upload, and go through all proxies and WebViews without changes |
| A copy of each blob on the disk of the service, for a seek | More data to remove, and it saves only some seconds |
| A write of the pieces directly to the path of the file in the vault | A sync or Obsidian then sees an incomplete file |
