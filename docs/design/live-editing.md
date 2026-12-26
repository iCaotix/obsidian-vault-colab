# Live co-editing

With live co-editing, two or more people can type in one note at the same time and see the cursors of the others. It is an addition to the [sync](sync.md#sync-algorithm) and does not change where data is stored. Git contains the authoritative data. The live state of a note is a cache, and the service commits it as all other changes.

**Pieces.**

- The text of the note is in a [Yjs](https://yjs.dev) document. This is a CRDT, which merges concurrent edits without a decision by a server.
- The plugin binds the document to the editor of Obsidian (CodeMirror 6) with `y-codemirror.next`.
- The plugin draws the cursors of the other people from Yjs *awareness* with its own code. The caret of `y-codemirror.next` contains the name of the person as text in the editor. When a phone keyboard changed the word at the cursor, the name went into the note. The caret of the plugin is an empty element, and its name and dot are CSS generated content. The plugin accepts the colors from other devices only as hex values.
- The service runs a [Hocuspocus](https://tiptap.dev/docs/hocuspocus) server for the documents at `/live`, a WebSocket on the same port as the service. Thus Caddy must only forward WebSockets.
- The node-server of Hono answers HTTP. The service gets the `upgrade` events of the server directly. `/live` goes to Hocuspocus through the Node adapter of `crossws`, which the Hocuspocus server also uses. `/events` goes to the events ([Working copy and Save](working-copy.md)). All other paths get `404`. (`@hono/node-ws` must have node-server 1.x, and the Hocuspocus server must have its own port.)
- A WebSocket message has a maximum of 4 MiB. The service closes a socket that does not authenticate in 10 seconds.

**Which notes.** Markdown files (`.md`) in all mounts, while they are open in an editor and the device is online and logged in. Other files, and closed notes, sync as usual. For `.canvas` and other JSON, a structured document is necessary, and not text. This is possible later, but it is not planned.

**One document per file in the repo, not per mount.** The owner edits `Projects/Trip/Packing.md` through their root mount, and a recipient edits `Packing.md` through a share mount. The two must get the same document. The plugin asks for it with `POST /mounts/{id}/live {path}`. This applies the usual access rules and the path check, and answers an opaque document id. The id is an HMAC of the repo id and the repo path, with a key from the master key. Thus it is the same for all users with access, and gives a recipient no data about the repo or the path.

**Access over the WebSocket**, which applies the [access rules](security.md) to each connection:

1. The plugin authenticates each connection with its session token, in the first message of Hocuspocus, never in the URL.
2. The service compares each document that a connection opens with the ids that `POST /mounts/{id}/live` gave to that user. It applies the access rules of the mount for that id again. It rejects all other documents. The client gets `unauthenticated` or `forbidden` for a rejected document.
3. A read-only share opens the document as a read-only connection, and the service discards its updates. The plugin also makes the editor not editable.
4. These changes apply to open connections immediately: a stopped share, a share that becomes read-only, a removed owner, a disabled account and an ended session. The service closes the connections or makes them read-only. After each API request that changes data, the service does steps 1 to 3 again for each open connection. It does not do this after commits and live ids.
    - A connection without access gets a stateless `{"event": "revoked"}` and is closed.
    - If the mode of a share changed, the connection gets `{"event": "mode", "mode": "ro"}` (or `"rw"`). It becomes read-only, or editable again.
5. These limits apply:
    - 50 documents for each WebSocket and 20 WebSockets for each user. Above this, a document is rejected as `too_many_documents` or `too_many_connections`.
    - 3000 messages for each WebSocket in one minute, for text and cursors together, as a token bucket. Above this, the connection of the document closes as `rate_limited`, and the plugin connects again.
    - 2 Mi characters for one note. A longer note is not live (`too_large`). A document that becomes longer accepts no more edits.
    - Before the authentication, a message has a maximum of 4 MiB, and the limits of Hocuspocus for queues without authentication apply.

**Loading and committing.**

- **Load:** the service makes a document that is not open from the blob of the file at the branch head. It records the sha of that blob as the *base* of the document.
- **Write:** the service writes the text of the document into the working copy ([Working copy and Save](working-copy.md)), with the base as the expected sha (the debounced store of Hocuspocus).
    - This occurs 2 seconds after the last edit, a maximum of 10 seconds apart while users type, and when the last editor leaves. It also occurs for all the open documents when the service stops.
    - The number of bytes that each person typed, as bytes of their updates, goes into `work_changes`. Thus the save that commits the note has the user who typed the most as its author, and the others as co-authors.
    - If the text is the same as its base, the service writes nothing. After a different error, the service tries again after 30 seconds while the document is in memory.
- **Git moved meanwhile:** a device without the live note used **Sync now**, or a different Git client pushed. The commit then answers a conflict.
    - The service merges the base, the document and the new blob line by line. It applies the difference to the document as a separate edit, line by line. Thus unchanged text and its cursors stay in position.
    - Where the two sides changed the same lines, the rule is that of a [sync](sync.md#conflict-handling): the version in the working copy stays in the note, and the live text becomes a conflict copy with the name of the user who typed the most. The service writes the copy before it changes the document. Text that users type during that write also goes into the copy. The editors get a stateless `{"event": "conflict", "copy": "<file name>"}`, and the plugin tells its user. No typed text is lost.
    - Then the service writes again, a maximum of five times in sequence. Editors see that change live.
    - If the file was deleted in Git at the same time, the service makes it again with the text of the document. An edit has priority over a deletion, as in Sync now.
    - The same can occur without a conflict. The working copy changes, and the blob of the file is then different from the base of an open document. The cause can be a change from a device, a save or a change of the branch.
    - The service examines repos with open documents at intervals of 15 seconds, and fetches them a maximum of one time in each fetch interval. Thus a push from a different Git client also shows.
- **Renamed or deleted in Git:** the service sends a stateless `{"event": "gone"}` to the editors of the document and closes it. The plugin tells its user. If a document has live edits that are not committed, it stays open, and its next commit makes the file again. An edit has priority over a deletion.
- **Crash safety:** until a document is committed, its Yjs state is in SQLite (`live_state`, `live_updates`). This is a snapshot from its load and after each commit, and each update after that when it comes. The updates of the service from Git are included. Thus a crash causes no loss of data that the service received.
    - The Database extension of Hocuspocus stores only at the same time as the commit. Its SQLite extension must have the native `better-sqlite3`. Thus the service writes the rows directly with `node:sqlite`.
    - The service makes the kept state again from the snapshot and the updates. It does this when it starts, before `/live` accepts connections, and before a document loads again. If the base is still the blob of the file at the head, the service commits the text, and the updates give the authors. If not, the text goes into a conflict copy in the same folder, `<name> (conflict <date> <user>).md`.
    - A recovery can be unsuccessful, for example when there is no connection to the host. The service then tries again at intervals of 15 seconds. The document cannot open until the recovery is successful.

**On the device.**

- **Binding:** the plugin adds one editor extension, a CodeMirror compartment in each editor. It is empty until the note is live, and then contains `yCollab` for the note. Obsidian uses the same editor when a different file opens in its tab. Thus the binding follows the file that the editor shows. A Markdown note in a mount of the vault goes live if the user is logged in and the service permits it. **Live editing** must also be on in the settings (the default). All the notes share one WebSocket, and two or more editors of one note share its document.
- **A new document for each connection:** a lost connection ends all the live notes, and a new binding starts from a new Yjs document. After a restart, or after all users left a document, the service makes the document from Git again, with new Yjs item ids. If an old document syncs into it, the text of the note is there two times. While there is no connection to the service, an editor tries again after 2, 5, 15 and 30 seconds. After that, it tries at intervals of 60 seconds. Before the binding, the editor must show exactly the live text. If a note is different, its offline edits go into the document first (see below).
- **Offline edits:** if the user edits a note while the device is offline or has no connection, the note is different from the live document. Before the binding, the plugin does a three-way merge.
    - The base is the last text that the device had in common with the document. An edit that the service did not confirm is not in the base. Thus the merge brings it in after the connection was lost. The base is in memory after a lost connection, and is stored for each file when a note is no longer live. If there is none, the base is the text of the file at the last Sync now, which clears the stored texts. The text of the device is one side, and the text of the document is the other side.
    - The difference between the text of the document and the merged text goes into the document as edits of this device, line by line. The editor then shows the merged text.
    - Where the two sides changed the same lines, the note is not live. The plugin writes the text of the editor into the file and starts a sync, which has the rules for conflicts and makes a conflict copy. The editor tries again after 2, 5, 15 and 30 seconds, and then at intervals of 60 seconds. When the file and the document agree again, or can merge, the note is live. If automatic sync is off or paused, this is after the next **Sync now**.
    - The same applies to a changed note in a read-only share, and to a note without a base.
    - A connection can stop when the service has a part of the last edits and did not confirm them. The text of the new document is then an earlier text of this device, and not an edit of a different user. The plugin knows the texts that it sent, and uses such a text as the base. Thus a lost connection alone makes no conflict copy.
    - The plugin never replaces the document with the file, or the file with the document.
- **Sync now and live notes:** while a note is live, the service commits it. **Sync now** does not change the file and the base of such a path, or renames that include it. This applies if the note is in the working copy or has a base on this device. The result is that a live note never becomes a conflict copy of itself, and is never committed two times.
    - If a live note is new on this device and is not in the working copy, it goes out as a usual new file. The live document writes only text that is different from that in the working copy. Without this rule, an empty new note goes to no other device until it is closed.
    - When the note is no longer live, the file contains the text of the service. Thus the next sync finds that it is the same as Git, and records the base without a commit.
    - A user can rename or delete a note immediately after they typed in it live. The old path then stays in the working copy with the live text. No sync on this device saw that text. But the plugin recorded it at the end of the live state (Offline edits). Thus the next sync knows that the file at the old path is from this device and not a later edit by a different user. It deletes the file there and does not pull it. If there is a different text, it is from a different user and has priority over the deletion.
    - A different user can delete a note after the live state ended. If this device did not sync after the live text, its disk contains a text that is different from its last sync. That text is the recorded live text, thus it is not an edit on this device. The next sync deletes the file and does not send it again. If the text on the disk is different from the recorded text, the user edited it after the live state, and the sync sends it again.
    - A closed or renamed note stays live until the service confirms the last edits, for a maximum of 5 seconds. Only then the plugin records the text. Without this wait, the recorded text does not contain the last edits, and a renamed note comes back with its old name.
    - A rename changes the path of the file in an editor without an editor update. Thus the plugin tells the editor bindings about each rename, and the editor stops the use of the old name immediately.
    - Obsidian writes the text of an editor into the file some seconds after an edit. At a rename, the plugin writes it immediately, and a sync waits for this. Without this rule, the sync sends an old text for the new path, and the live text becomes a conflict copy. This is important after **Restore** in the file history.
- **Undo:** in a live note, undo removes only the user's own edits, and not those of other people. The history of Obsidian also removes those of other people. Mod-Z and Mod-Shift-Z go to `UndoManager` of Yjs before the history of Obsidian gets them. Changes from other people do not go into that history. Thus the **Undo** command of Obsidian, for example in the toolbar of a phone, also removes only the user's own edits.
- **Presence and read-only shares:** the status bar shows a live note as `● Live with alice, bob`. It shows `read only` for a read-only share, and the editor then accepts no input. Obsidian mobile has no status bar. There, the header of the note gets an icon with people, and a tap on it shows the same text as a notice. The cursors and selections of other users show their username, in one color for each person, from Yjs awareness.
- **Reconnecting:** after sleep, a lost network or a phone app in the background, the plugin connects again and gets the changes. Edits from that time merge as above. If the app was in the background for more than 30 seconds, or the network comes back, the plugin closes its WebSocket. The reason is that the WebSocket can be lost and give no signal. All the editors then bind again immediately to a new document, and do not wait for their next retry.

**What a recipient can and can't see** has one more row: the usernames and the cursors of the other users in the same note, while they are in it. The service does not store data about presence.

## Decisions

- **Hocuspocus** serves the documents. The alternative was `y-websocket` with our own server code.
- **Presence:** cursors and selections with usernames, one color for each person, and the users who are in the note in its status.
- **One rule for conflicts:** if two versions of a note changed the same lines, there is a conflict copy, for a live note and for all others. The alternative was to keep the lines of the two versions in the note. This gives a changed paragraph two times, and makes the properties of a note invalid.
- **All Markdown notes in all mounts** are live while they are open, also in the root mount. Thus the laptop and the phone of one person also edit live.
