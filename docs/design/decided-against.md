# Decided against

These functions are decided against. Do not suggest them again without a new reason. The [non-goals](../design.md#non-goals) of the system and the alternatives for [web pages](web-pages.md#decided-against) have their own lists.

## Sealed repos

**Considered and dropped:** an option that hides the notes of a repo from the person who runs the service. The service keeps only encrypted files. A device of an owner has the keys and the Git credential, and it commits and pushes to the Git host, where the files stay readable.

The reasons against it:

- Vault Collab is made for your own infrastructure. The person who runs the service is then the owner, or a person whom the users trust. Tell the users that this person can read their notes.
- It removes functions. A save, also that of a recipient, waits until Obsidian is open on a device of an owner. There are no SSH keys, no Git LFS and no file history. Live editing needs a different server.
- It is much new code: a Git client in the plugin, the keys of users and devices, their recovery, and signed states. A mistake there loses notes or shows them.
- The Git host has the readable notes in any case.

**Without new code,** run the service on a computer at home. A rented server then only forwards the encrypted connection, and TLS ends at home. Persons with their own service can share folders through [federation](federation.md).

The same decision applies to a separate part for the Git work, with the credential and the readable text at the home of the owner. It was only necessary for sealed repos.

The plan had a test of Git on the devices: a small Git client in the plugin can push from an Android phone and an iPad to a test server. The Git libraries for JavaScript closed Obsidian on the phone with a large vault. The history of this repo contains the full plan (`docs/encryption-plan.md`), and the branch `spikes/git-on-devices` contains the test.

## Git on phones without the service

**Tried and dropped:** a fork of Obsidian Git with its own Git core for devices with little memory. The aim was a smaller solution than Vault Collab: only a plugin and a Git host, without a service. The fork makes the clone of a large repo possible, but it does not solve large files. Do not try it again while the limit below is there.

**The cause** is `requestUrl` of Obsidian, and not the Git code. It cannot stream. In the Android app, its native part collects the full response in memory and gives it to JavaScript as one base64 string. The code of the iOS app was not examined. One request uses all the memory at a size between 16 and 50 MiB ([Large files](large-files.md)). isomorphic-git, the library of Obsidian Git, also downloads a clone as one pack and has it in memory more than one time.

**What was built:** a Git core in TypeScript that replaces isomorphic-git fully.

- It uses protocol version 2 and partial clones: first the commits, then the folders of the newest commit, then the files in groups of approximately 4 MiB. Old versions of a file come when the user opens them.
- A large push goes in parts of approximately 4 MiB through a temporary ref.
- An interrupted clone or pull continues. A file that closes Obsidian two times is skipped on that device.

**What the tests showed:** a repo with a pack of 118 MB needed 1 GB of memory with isomorphic-git, and 224 MB with the new core. This was a simulation of a phone on a computer. Obsidian on the desktop also operated correctly with the new core. There was no test on a real phone. The problems below stay also if such a test is successful.

**Why it is not a solution:**

- **A file is always in one response.** The Git protocol cannot divide a file, and a Git host does not do it. Thus a file above the limit of `requestUrl` does not come to the phone.
- **A large file from the phone has no good way out.** If a user commits one, each push can close Obsidian.
- **Git LFS does not operate** on the phone. An LFS file shows as its pointer. LFS downloads in pieces are possible, but the usual LFS upload sends the file in one request.
- **The phone does the difficult work:** packs, merges and interrupted transfers, with little memory, while the system can stop the app at any time. The core must also operate with the limits of each Git host.
- **The fork must follow Obsidian Git,** which changes frequently in the same files.
- Live editing, and shared folders for people without access to the repo, need a service in any case.

These ways around the limit were also examined:

| Way | Result |
| --- | --- |
| Git as WebAssembly | It needs the same large download through `requestUrl`. wasm-git closed Obsidian on the Android phone in the test for the [sealed repos](#sealed-repos) |
| A different JavaScript library | just-git also closed Obsidian on the Android phone in that test |
| A large file as a sequence of Git deltas, each with the next 4 MiB | A test with 100 MB operated with plain Git and Gitea. But the server keeps each version until its next cleanup, here 1.36 GB. There was no test with GitHub. It helps only for uploads |
| A replacement of `requestUrl` by the plugin | The memory is used in the native code, which a plugin cannot change |
| `downloadFile` in the native code of the Android app | It writes to the disk without the memory limit, but it is not in the plugin API. It has no `POST`, which Git needs for packs, and no upload |

**The solution is the service.** It does the Git work, and the devices exchange only small pieces with it, in the two directions.

**A new reason** to examine this again is a `requestUrl` that reads from a file and writes to a file.

The code of the fork was not published and is deleted.

## Sync and Git

- A store for the content on the service, for example a change log, with Git only as an export. Git is the store, because the users own their content and it has an unlimited history.
- A function that skips a file that crashed Obsidian.
- A conflict solution that selects the newer or the larger file, because it loses text.
- Branches, staged files and amended commits.
- Progress while the service saves after **Save**, and while a login runs after its dialog closes. Nothing shows until the notice.
- The status bar of Remotely Save on a phone, because users tell that it is broken.

## Work together

- Live editing of canvases and bases.
- The list of the people who looked at a page, because it tells the owner what other people read.
- Messages by email or push while Obsidian is closed. The service has no mail server, and a plugin cannot get a push message.

## Functions that Obsidian or other plugins have

- Databases, forms and automations, because Obsidian has Bases and community plugins for them.
- Synced blocks, backlinks and templates, because Obsidian has embeds, links and templates.
- An AI assistant. An agent can have its own account with one shared folder. The author of its commits is then this account.

## Service

- An uptime probe of `/healthz` ([Monitoring](deployment.md)).

## Settings

These suggested settings are decided against:

- a reload after settings or plugins changed on a different device
- notices
- the names of other users at their cursors
- one folder for conflict copies
- the users who can save
- a template for commit messages
- an end date for a share
- live editing for each share
- the lifetime of sessions and invites
- a storage limit

## Functions that use the internal API of Obsidian

Each update of Obsidian can break them.

- The `raw` event of the vault for changes in `.obsidian/`.
- The floating status button on a phone. The icon in the header of the open note uses the public API ([Working copy and Save](working-copy.md)).
- The function that keeps the phone on.
- Backups into File recovery.
