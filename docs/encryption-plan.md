# Sealed repos: implementation plan

This document contains the steps to hide the notes from the person who runs the Vault Collab
service. Only the test of Git on the devices is done
([Results](#results-of-the-test-on-the-devices)). Before you use the names below, compare them
with the code.

**Contents**

- [Do you need this?](#do-you-need-this)
- [Goal](#goal)
- [The one idea that makes it possible](#the-one-idea-that-makes-it-possible)
- [What the operator can still see](#what-the-operator-can-still-see)
- [What changes for the users](#what-changes-for-the-users)
- [The design](#the-design)
- [Results of the test on the devices](#results-of-the-test-on-the-devices)
- [Steps](#steps)
- [Decided](#decided)
- [Decided against](#decided-against)
- [Open questions](#open-questions)

## Do you need this?

**Possibly not.** Vault Collab is made to run on your own infrastructure. If you own the server,
you are the operator, and this plan hides your notes only from yourself. An open repo is then
the correct selection. It has more functions and fewer parts that can fail.

This is also not a special problem of Vault Collab. Most self-hosted software operates in the same
way: the server can read the data that it stores. Typical examples are file sync, photo, wiki and
Git servers, in their usual configuration. TLS protects the data on the network, and the encryption
of a disk protects a disk that is stolen. The two do not protect the data from the operator of a
server that runs. Some products have end-to-end encryption, frequently as an option, and it usually
removes some of their functions. The same occurs here.

| Condition | Sealed repo |
| --- | --- |
| You run the service at home, only for yourself | Not necessary |
| You run it for family or friends, and they trust you | Not necessary. Tell them that you can read their notes |
| You run it for persons who do not want to trust you | Useful for them |
| A different person runs the service for you | Useful |
| The service runs on a rented server | Useful if you do not trust the provider, its backups, or the security of the server |

There is also an alternative without new code. Run the service on a computer at home. A rented server
then only forwards the encrypted connection, and TLS ends at home. The provider sees no notes. Persons
with their own service can share folders through federation.

Thus a sealed repo is an option for each repo, and never the default.

## Goal

The **operator** of the service cannot read the notes in a sealed repo, also if they change the
service or read its disk and its memory.

These parts contain the readable notes, because this is their purpose:

- the Git repo, on the host that its owner selected
- the devices of the owners, and the devices of the recipients for their shared folders

**Not included:**

- Protection from the Git host. The repo stays a usual repo, with readable files and diffs.
- Protection from a person who has an unlocked device.
- Protection from a recipient. They can keep a copy of all that they received.
- Protection from an operator who stops the service or deletes its data.

## The one idea that makes it possible

Today, the service has the credential of the repo. With this credential, the operator can clone the
readable repo. Thus encryption on the service has no effect while the service has the credential.

In a sealed repo, the Git work moves from the service to the devices of the owners:

```mermaid
flowchart LR
  O["Devices of the owners<br/>have the keys and the<br/>Git credential"]
  A["Devices of a recipient<br/>have the key of<br/>the shared folder"]
  S["Vault Collab service<br/>encrypted working copy<br/>no keys, no credential"]
  H["Git host<br/>readable repo"]
  O <-->|encrypted| S
  A <-->|encrypted| S
  O <-->|readable: fetch, commit, push| H
```

The service keeps the functions that do not need readable notes: accounts, the access to mounts, the
working copy, the events, and the decision which of two concurrent changes is first. A recipient
still never gets the repo, its address, its credential or its history.

## What the operator can still see

Tell this to the users. Do not use the words "zero knowledge".

- the accounts, their author names and emails, and the devices
- who shares a folder with whom, and the mode of the share
- the number of files and folders, their structure, and the size of each file
- when each user changes which encrypted file
- that two files in one key area have the same content, or that a file got an earlier content again

The last item has one more effect. If the operator can get a user to add a file that the operator
selected, they can see if the same file was already there. Obsidian Sync has the same limit and
[tells its users](https://obsidian.md/help/sync/security).

## What changes for the users

| Function | Open repo | Sealed repo |
| --- | --- | --- |
| Automatic sync on all devices | Yes | Yes |
| Save to Git | The service does it | A device of an owner does it |
| **Save** of a recipient | Immediate | Waits until Obsidian is open on a device of an owner |
| Automatic save at night | Yes | When a device of an owner opens the next time |
| Pushes from other Git clients | The service fetches them | A device of an owner fetches them |
| Credential | SSH deploy key or HTTPS token | Only an HTTPS token, because phones have no SSH |
| The Git host | The service must have a connection to it | The devices of the owners must have one |
| Live editing | Yes | Not before step 10. Until then, notes sync some seconds after a change |
| Merge of two edits | Device and service | Only the device, with the same rules |
| Renames in **Show unsaved changes** | Files with similar content | Only files with the same content |
| A copy of the unsaved changes on the Git host | Yes | No. The devices have these files |
| Git LFS ([Git LFS per repo](design/git-lfs.md)) | Yes | Not available |
| The key of a [web page](design/web-pages.md) | The service has it | Encrypted with the key of the user |

## The design

**Sealed is a property of the repo.** An owner selects it when they connect the repo, and it never
changes. A share gets it from its repo. There is no repo with some sealed files and some open files.

**The service keeps its working copy.** A sealed repo has a bare clone on the service as today, but
it has no remote. Its blobs and the names in its trees are encrypted. Thus the tree, the blob reads,
the changes, the uploads, the events and the check of the expected sha use the code of today. In this
clone, `known_head` is the last saved state. The difference between it and the working copy is the
unsaved changes, as today.

### Keys

| Key | Who has it | Purpose |
| --- | --- | --- |
| Key pair of a user, for encryption | The devices of the user | To receive the keys of repos and folders |
| Key pair of a user, for signatures | The devices of the user | To sign a state (step 7) |
| Key of a repo | The owners | All files that are not in a shared folder |
| Key of a shared folder | The owners and the recipients of this folder | The files in this folder |

- **Each shared folder has its own key.** If a recipient has the key of the repo and gets encrypted
  files from the operator, they can read the full vault. A path of a share cannot contain a different
  share. Thus each file has exactly one key.
- **The first share of a folder encrypts its files again** with the new key, as a usual change of the
  working copy. Nothing changes in the Git repo.
- **The end of a share makes a new key** for the folder, and encrypts its files again for the persons
  who stay. The same applies when an owner is removed.
- **Transport.** The service stores each key only in encrypted form, one time for each person who can
  use it.
- **Storage on a device:** the keychain of Obsidian (`app.secretStorage`), adjacent to the session
  tokens. Never in `data.json`.
- **The login password is never a source of a key.** The device sends it to the service.

**A new device** gets the private keys of its user in one of two ways:

1. **Add a device.** A device with the keys makes a random secret and shows it in the QR code,
   together with the setup code. It encrypts the private keys with this secret and stores them on the
   service for 15 minutes and for one use. Today, the service draws the QR code. For a sealed repo,
   the plugin must draw it, and the secret must never go to the service.
2. **Recovery code.** The user gets a random code with at least 128 bits one time, to print or to
   write down. It is not a password that the user selects, because the operator can try such
   passwords without a limit.

A setup link from the admin only logs in. It cannot contain a key.

**Lost keys are not a loss of notes.** The Git repo and the devices contain the readable files. The
user makes new keys and connects the repo again. But unsaved changes that are only on the service are
lost.

**A lost device** has the keys and the Git token. The user ends its session, makes new keys, and
revokes the token on the Git host. The plugin must show these three steps together.

### Format of a file

- AES-256-GCM in parts of 1 MiB, through WebCrypto. A header contains the version and the id of the
  key.
- **The same content always gives the same encrypted file.** The key for each file comes from an HMAC
  of its content. The sync compares shas, also on the first sync of a device. With a random result,
  each device must download all the files to compare them. The cost is in
  [What the operator can still see](#what-the-operator-can-still-see).
- The HMAC also shows if a file is damaged or changed. The device examines it after the decryption.
- **Names** are encrypted one path segment at a time, also always with the same result, as lower-case
  base32. Thus the folder structure stays, and the service can apply the path of a share. Encrypted
  names are longer than 255 bytes in some cases. This is not a problem, because no computer checks
  them out.
- The sha in the sync is the Git sha of the **encrypted** file. Thus the sync algorithm does not
  change. Only these places change: the hash in `engine.ts`, `incoming.ts` and `obsidian/live.ts`, and
  the requests in `services.ts`.

### A device must not trust the service

- **Never accept an open file in a sealed repo.** The device records that a repo is sealed. If the
  service then sends a readable file, or tells that the repo is open, the sync of the mount stops with
  an error. Without this rule, the operator can remove the encryption.
- **Examine each path after the decryption**, with the rules of `paths.ts`. The service cannot do this
  any more. This also applies to names that are different only in letter case, and to the ignore list
  of the repo.
- **Signed states** (step 7). The operator cannot make a new file, but can send an old one or exchange
  two files with the same key. This is important for `.obsidian/plugins/`, because Obsidian runs this
  code. Thus the device that makes a change signs the new tree of each key area, with a counter. Other
  devices reject a tree without a signature of a member, or with a lower counter.
- **The admin page never gets a key**, because the operator controls its code.

### Save, on the device of an owner

1. Get the save lease of the repo from the service. It is valid for one minute and prevents two
   devices that save at the same time. If it fails, no data is lost, because step 5 is safe without
   it.
2. Read the commit and the trees of the branch from the Git host, without the files
   (`filter blob:none`, `deepen 1`).
3. If the branch changed, first bring in these changes (see below).
4. Make the commit from the unsaved files of the mount. The author and the co-authors come from
   `work_changes`, as today.
5. Push, never with force. The push contains the expected position of the branch. If a different
   client was faster, the host rejects it, and the device starts again at step 2.
6. Tell the service which files are saved. The service moves `known_head`.

If Obsidian closes between steps 5 and 6, the next save finds that the branch and the working copy
have the same files. They are then no longer unsaved, and there is no second commit.

**Changes from other Git clients.** A device of an owner reads the branch when it starts, every five
minutes, and before each save. It compares the trees with those of the last save, and downloads only
the files that changed. The rules are those of [When the branch
moves](design/working-copy.md). They move from `git/work.ts` to the shared package, and the
two sides use the same code. The result goes to the service as a usual change.

**Large files.** One request with a large file closes Obsidian on phones. The client pushes such a
file in pieces: each push contains "the previous file, and 4 MiB after it" as a Git delta. A temporary
branch keeps the pieces on the host until the commit. After an interruption, the client reads this
branch and continues.

### The Git client

It is our own code. The first version is `git-client.ts` in the test plugin, on the branch
`spikes/git-on-devices`. The client does not have a clone
on the device and never checks out files. Thus it cannot replace a note in the vault. The sync already
knows the files that changed. Thus it also does not have to compare the full vault with Git.

## Results of the test on the devices

The test plugin ran on an Android phone and on an iPad, against a Git server on a computer in
the same network. The large vault has 5,000 notes and 40 MiB of pictures.

| Own client | Android phone | iPad |
| --- | --- | --- |
| Commit and push 50 notes to the large vault | OK, 0.7 s | OK, 0.7 s |
| A push after a different client pushed | rejected, as expected | rejected, as expected |
| A file of 16 MiB in one request | OK, 2.5 s | OK, 6.6 s |
| A file of 100 MiB in pieces of 4 MiB | OK, 46 s | OK, 42 s |

The times include the check on the computer, which is a large part of the time for the file of
100 MiB. One save of one note downloaded 0.12 MB and sent 5 KB.

| Library, one save to the large vault | Android phone | iPad |
| --- | --- | --- |
| isomorphic-git | **Obsidian closed** | OK, 4.7 s |
| just-git | **Obsidian closed** | out of memory |
| wasm-git | **Obsidian closed** | error during the clone |

Each library downloaded approximately 43 MB for this save. isomorphic-git in the configuration of
Obsidian Git took 16 s and 7 s for a vault with only 300 notes.

In Node, the client also pushed to Gitea, and read public repos on GitHub, GitLab and Codeberg.

**Not tested:** a push to GitHub or GitLab, an iPhone, a connection that is slow or stops, and the
signature and key functions of WebCrypto on the devices.

## Steps

`S`, `M`, `L` and `!` are the same as in [TODO.md](../TODO.md). Each step is committed with its tests
before the next step. Steps 1 to 8 make the first release, for one person with more than one device.

**0. Push to GitHub from a phone** (`S`, with the owner)

- Use the test plugin of the branch `spikes/git-on-devices`, with a temporary repo and a token for only this repo.
- Add the WebCrypto functions of steps 2 and 4 to the test plugin. Run it on the phone and the iPad.
- **If GitHub does not accept the pieces,** set a limit for the size of a file in a sealed repo. Do
  not start step 1 before this result.

**1. The Git client in the plugin** (`! M`)

- Put the client into `packages/plugin/src/git/`, with one request function for `requestUrl`. It uses
  `filter blob:none` and `deepen 1` of protocol version 2, builds its own packs, and reads them with a
  zlib library that gives the number of bytes that it read.
- Continue an interrupted push in pieces. Delete temporary branches that no transfer uses.
- Clear errors for a token without access, for a protected branch and for a missing branch.
- **Check:** tests against `git-http-backend` with `receive.fsckObjects`, a race of two clients, and a
  stop after each request.

**2. The format** (`! M`)

- `packages/shared/src/seal.ts`: encrypt and decrypt a file and a name, with WebCrypto, in Node and in
  Obsidian. Fixed test vectors in the repo.
- A person who does not work on this project examines the format before step 8.
- **Check:** a changed byte, a missing part, two exchanged parts and an incorrect key all give an
  error.

**3. Sealed repos on the service** (`! L`)

- A new schema version: `repos.sealed`, the public keys of users, and the encrypted keys of repos and
  folders. A sealed repo stores no URL, branch or credential in readable form.
- `POST /repos` with `sealed`, the save lease, and the message about saved files.
- The service does no fetch, push, merge, backup to the host or automatic save for such a repo. `/live`
  answers `409 sealed`.
- **Check:** after a full test run, a search in the complete data directory, the database snapshot and
  the log finds no known text, file name, repo address or token.

**4. Keys and devices** (`! L`)

- Make the key pairs, the recovery code, the QR code in the plugin, and the steps for a lost device.
- **Check:** a test reads all requests of the plugin and finds no key and no secret of a QR code.

**5. Sync** (`! M`)

- A codec between the sync engine and the requests. For an open repo, it changes nothing.
- The rules in [A device must not trust the service](#a-device-must-not-trust-the-service), without
  the signatures.
- **Check:** the tests of the sync engine run two times, with an open repo and with a sealed one.

**6. Save and outside pushes** (`! L`)

- The sequence in [Save](#save-on-the-device-of-an-owner), **Save selected**, the message, and the
  automatic save when a device opens.
- Show clearly if changes wait for a device of an owner, and how long.
- **Check:** a stop between each two steps, two devices that save at the same time, and a force push.

**7. Signed states** (`! M`)

- **Check:** a test service that sends an old tree, exchanges two files, or removes a file. The device
  must reject the first two, and must never delete a local file because of an incorrect tree.

**8. Connect, change and release** (`M`)

- **Connect this vault's repo** gets the selection, with the section [Do you need
  this?](#do-you-need-this) in short form. The default is an open repo.
- **To seal a repo that is open today,** the owner connects it again as a sealed repo. The vault then
  gets a new root mount, and the first sync encrypts and uploads the files. The other devices find the
  same files and download nothing. After that, the service deletes the open clone, and the owner
  deletes the old key on the Git host. Shares must be offered again.
- Tell the user that the operator could read the notes before this time, and that old backups of the
  service can still contain them.
- **A guide to verify the encryption.** It tells a user how to search the data of the service for the
  text of their own notes, as the check of step 3 does. [Obsidian
  Sync](https://obsidian.md/blog/verify-obsidian-sync-encryption/) has a similar guide.
- The design doc, the user guide, and a test in the dev vaults and on the devices.

**9. Shares** (`! L`)

- The key of a folder, a new key after the end of a share, and a **Save** of a recipient that waits for
  an owner.
- **Safety code.** Two persons compare a short code or scan a QR code. Without this, the operator can
  give the public key of a different person to the owner. The dialog shows "not verified" until then,
  and the plugin gives a warning when a key changes.
- The same for users of peers, whose public keys come through the directory.

**10. Live editing** (`! L`)

- A relay that stores and forwards encrypted Yjs updates and cursors. Hocuspocus must read the
  document. Thus it is not possible to use it here.
- The first device makes the document from the file, and the service permits this only one time. If two
  devices do it, the text is there two times.
- One of the connected devices writes the text into the working copy. `mergeClean` and `textEdits` are
  already in the shared package.

**11. A helper that is always on** (optional, `L`)

- A small container that an owner runs at home, with the keys and the credential. It only connects to
  the outside. It saves at night, uses SSH deploy keys, and pushes large files. It can use the Git code
  of the service.

**12. Versions between two saves** (optional, `M`)

Git contains the saved versions, and an owner can read them on the Git host. But each sync replaces
the last state of the working copy. Thus a version that no user saved is lost. Obsidian Sync keeps
such versions on its server, also encrypted, for a [limited
time](https://obsidian.md/help/sync/version-history).

- The service keeps the encrypted versions of each file for a set time, for example 14 days. It knows
  the sequence of the versions, but not their content.
- The device gets the list, downloads the selected version and decrypts it. A restored version is a
  usual change.
- A recipient sees only the versions after the start of their share. The service applies this rule.
- The owners keep an old key until the last version that uses it is deleted.
- The versions are full files, because the service cannot calculate the difference between encrypted
  files. Thus large files need a shorter time or a limit.
- This also helps to restore notes after a deletion that went to all devices. It does not replace the
  [file history](design/history.md), which needs the readable history on the service and is thus not
  available for a sealed repo.

## Decided

- The operator of the service must not be able to read the notes. The Git repo and the devices
  contain the readable notes.
- Changes go to Git only while Obsidian is open on a device of an owner. Until then, they wait
  on the service, encrypted.

## Decided against

| Alternative | Reason against it |
| --- | --- |
| Encrypted files in the Git repo, with the key on the service | It protects from the Git host, which is not the goal. The operator can still read the notes |
| The service gets the key only for the time of a save | An operator who changes the service can keep the key |
| isomorphic-git, just-git or wasm-git | They download the full vault for each save, and closed Obsidian on the Android phone |
| A password as the source of the key | The operator can try passwords without a limit |
| An option that encrypts the content but not the names | It has almost the same cost for the user, and file names frequently contain private data |
| A change between open and sealed in the same repo entry | During the change, a device cannot know if a readable file is correct or an attack |

## Open questions

- **Curves.** X25519 and Ed25519 are usual, but older phones do not have them in WebCrypto. P-256 is
  available on all devices that Obsidian supports. Step 0 gives the result. Use P-256 if one of the
  test devices does not have the others.
- **The Git host gets the notes in any case.** Must the plugin give a warning if the operator of the
  service also runs the Git host, for example a Gitea on the same server? Then a sealed repo has no
  effect.
- **Time of the host for large files.** The host makes the full file again for each piece. For 100 MiB,
  this is 25 times. Step 0 shows if GitHub has a limit for this.
- **More than one owner.** Each owner needs a credential for the Git host. Do they share one token, or
  does each owner enter their own? With their own token, the removal of an owner is simpler.

## A related problem today

The [data model](design/data-model.md) tells that only the repos and the clones contain note content. But the tables
`live_state` and `live_updates` contain the text of live notes until they are committed. Thus the
hourly snapshot of the database, and the backups of the server, can contain this text without
encryption. A solution is to encrypt these rows with the master key, as the credentials of repos. This
is also useful for open repos, and does not depend on this plan.
