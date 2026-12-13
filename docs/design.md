# Obsidian Vault Colab: vault sharing on any Git host

As of 2026-11-21.

## Summary

Obsidian Vault Colab keeps Obsidian vaults in Git repos on whatever host their owners choose, such as Gitea, GitLab, GitHub or a plain SSH server. Users can share single folders with each other. The service needs only push access to each repo, which one of the repo's owners grants.

A recipient mounts a shared folder as a top-level folder in one of their vaults and can read, edit, create and delete files in it. Their changes are pushed with the repo's credential, with the recipient as author. Only people with access to the repo on its host see that history.

Three pieces do this: the Vault Colab service with invite-only accounts, the Vault Colab plugin, which syncs by itself and has a **Save** command, and the Git hosts the users already have. The plugin's ID is `vault-colab`, because Obsidian's community plugin rules don't allow "obsidian" in a plugin ID.

**Goals**

- Every file in a vault syncs, including `.obsidian/` with its settings, themes and plugins.
- A user can have several vaults, and a repo can have several owners.
- A vault's root lives in a Git repo on any host that speaks Git over SSH or HTTPS. The service needs only push access to it.
- An owner shares a folder at any depth. The recipient mounts it at the top level of one of their vaults, under a name they choose.
- Recipients' edits are committed with the recipient as author, and pushed with the repo's credential.
- Recipients never get access to the owner's repo, its address or its history.
- It works on desktop and mobile with no Git on the device.
- Devices sync by themselves, and a commit happens when someone saves ([Working copy and Save](#working-copy-and-save)).
- Owners are warned when a repo grows past a size threshold.

**Non-goals**

- History access for recipients.
- Re-sharing, nested shares, or sharing single files.
- Sync while Obsidian is closed.
- Login through an external identity provider such as OIDC (dropped on 2026-12-09).
- Commit signing.
- Host-specific features: no host APIs, webhooks or pull requests. Git LFS is the one exception, opt in per repo ([Git LFS per repo](#git-lfs-per-repo-proposal), not built yet).
- End-to-end encryption: whoever runs the service can read every connected vault.

## Concepts

Everything the plugin syncs is a **mount**: a folder in one Git repo, mapped to a place in a local vault. A vault's root mount maps a repo's root to the vault root. A share the user accepted into that vault maps someone else's folder to a top-level folder.

| Term | Meaning |
| --- | --- |
| User | An account on the service, created from an invite, or by the admin with a setup link: username, a password (none for an account the admin created), and the author name and email that go into commits. |
| Vault | A named sync target of a user, one per Obsidian vault. It has an optional root repo and any number of share mounts. A user can have several vaults. |
| Repo | A Git repo connected to the service: clone URL, branch, credential. A repo can have several owners, and each of them can use it as the root of one of their vaults. |
| Repo owner | A user with full rights on a repo: use it as a vault root, share its folders, manage its credential, add other owners. |
| Repo credential | An SSH deploy key the service generates (recommended) or an HTTPS token. It belongs to the repo and is used for every commit to it, whoever made the change. |
| Share | An offer of one folder in a repo, made by one of its owners, to one recipient, with mode `rw` or `ro`. |
| Mount | A repo folder placed in a vault: the root mount (a repo's root at the vault root) or a share mount (a shared folder at a top-level folder named by the recipient). |
| Base | For each mount and file, the blob hash and (for text) the content as of the last successful sync. Kept by the plugin on each device. |

**Example.** Marcel's vault Personal has a repo on his Gitea as its root, and he shares `Projects/Trip/` with Anna. Anna has two vaults. She accepts the share into her vault Travel, whose root repo is on GitHub, and names the mount `Trip`. Her `Trip/Packing.md` is then `Projects/Trip/Packing.md` in Marcel's repo. When she syncs an edit, the service pushes a commit to Marcel's repo with that repo's deploy key, authored by Anna. Marcel sees it in his history on Gitea. Anna sees only the current files under `Trip/`, and never learns where Marcel's repo lives.

## Architecture

The plugin never talks to a Git host. It calls the share service, which checks access, works on its own clone of each vault repo, and pushes with that repo owner's credential.

```mermaid
flowchart LR
  M["Marcel, owner<br/>Root mount at the vault root<br/>Shares Projects/Trip/"] -->|HTTPS| S
  A["Anna, recipient<br/>Root mount + mount Trip/<br/>Edits Trip/ in place"] -->|HTTPS| S
  S["Vault Colab service<br/>Accounts and shares<br/>Checks every path<br/>Pushes as the owner,<br/>author = editing user"]
  S -->|as Marcel| RM
  S -->|as Anna| RA
  subgraph HA["Host A, e.g. Gitea"]
    RM["marcel/vault<br/>Projects/Trip/ shared<br/>History: Marcel only"]
  end
  subgraph HB["Host B, e.g. GitHub"]
    RA["anna/vault<br/>Only her own notes"]
  end
```

When Anna edits a file under `Trip/`, the commit goes to Marcel's repo, pushed with Marcel's credential, with Anna as author. Owners browse history wherever their repo is hosted; recipients never learn where that is.

- **Git hosts** hold the repos and their history. The service uses only the Git protocol and no host API, so Gitea, Forgejo, GitLab, GitHub and a plain SSH server all work.
- **Vault Colab service** (TypeScript on Node.js) holds accounts, invites, vaults, shares and repo credentials. It keeps a full bare clone of every connected repo, checks every path, and makes every commit by running `git`. It shares hashing and path code with the plugin.
- **Vault Colab plugin** (TypeScript) scans the vault through Obsidian's file-system adapter, so hidden folders like `.obsidian/` are included. It runs the three-way sync, writes conflict copies, and adds the commands **Log in**, **Save**, **Sync now**, **Share folder…** (also in a folder's menu), **Add a folder shared with you**, **Manage shares**, **Show conflicts**, **Connect this vault's repo**, **Manage this vault's repo**, **Logged-in devices**, **Create an invite (admin)** and **Log out**.

## Accounts, vaults and repos

Accounts are invite-only, and the service doesn't depend on any one Git host. Each user creates vaults, and connects repos by giving the service push access to them.

**Accounts**

- **Invites:** the admin creates single-use invite links that expire after 7 days. Redeeming one creates the account with a username, password, author name and author email. The first admin is created at deploy time from a vaulted password.
- **Setup links:** the admin can also create the account itself, in the admin page: username, author name and email, admin or not, and optionally a first vault. Such an account has no password. Instead the admin gets a setup link, `obsidian://vault-colab-setup?service=<service URL>&code=<code>`, shown once with its QR code and a welcome sheet to print. The code is 24 random bytes, stored as SHA-256, works once and expires after 7 days, like an invite. The plugin registers the `vault-colab-setup` link: opening it, or scanning the QR code on a phone, trades the code at `POST /setup` for a session of that device, and when the link names a vault, the device takes that vault without asking. Where the link does not open Obsidian, **Log in** takes it pasted, under *I have a setup link*. The link logs the device in whether the account has a password or not, like a magic link. Each further device gets a setup link of its own: from the user, in the plugin's **Add a device** (a command, and a button on the settings' Devices row), or from the account's **Manage** in the admin page. **Add a device** shows the link as a QR code to scan with the camera of a phone or tablet that has Obsidian and the plugin; it names the vault this device syncs, works for 15 minutes, since the device is at hand, and a new one revokes the user's earlier unused ones, so only the code shown last works, while the admin's for them stay (added on 2026-12-11); **Reset login** there ends every session of the account, here and at peers, clears its password, revokes its open setup links, and shows a new one. The admin page's own login takes a setup link too. The QR code is made by the service (`qrcode-generator`) and drawn by the page as SVG.
- **Passwords** are stored as Argon2id hashes. An account without a password has an empty hash, which never verifies.
- **Login:** the plugin's **Log in** command asks for the service URL, username and password, and calls `POST /login` with a device name. The service returns a session token (32 random bytes, stored as SHA-256, 90-day sliding expiry). The plugin keeps it in Obsidian's keychain (`app.secretStorage`, per vault and device, encrypted where the system can), never in `data.json`, and sends `Authorization: Bearer <token>` on every call. Its **Logged-in devices** command lists the user's sessions and ends one, for a lost device; expired sessions are removed at each login. Logging a device in again, with a password or a setup link, ends the session it replaces, and its sessions at peers, so a token the device forgot does not stay valid. A device whose session was ended says so at its next sync, instead of calling the service unreachable.
- **Author identity:** the name and email go into every commit the user makes, in any repo. The default email is `<username>@users.noreply.<service host>`, so a real address only shows up in someone's history if the user sets one.
- **Admin page** at `/admin`, a plain web page that needs no Obsidian, laid out like Obsidian's settings window in Obsidian's default theme, dark or light as the system is: a sidebar of pages with Lucide icons and a search that filters the page's rows, and groups of setting rows; messages come as notices at the top right: create accounts with setup links, create and revoke invites and setup links, reset an account's login, disable and enable accounts, end sessions, and see users, vaults, repos and shares. It sets people up without their Obsidian: it creates, renames and deletes (while empty) a user's vault, and sets or clears its repo. The admin connects that repo like any user, through the same repo endpoints, and so is its owner: deploy key to copy, verify, move, rotate the key, add and remove owners, disconnect. Setting a user's vault repo needs a repo the admin owns and makes that user a co-owner, which the page explains as the plugin does; the admin can then leave the repo. Repos the admin does not own are shown, never changed. Sharing folders stays with the owners, in the plugin (ruled on 2026-12-10). An account's **Manage** also changes its author name and email and whether it is an admin, never its username, which peers know it by; an admin cannot take their own role away, so the service keeps one. A disabled account can be deleted, never one's own: refused while it is the only owner of a repo, has shared folders it offered still open, or has folders from users of peers, and otherwise it takes the account's vaults, ownerships and the shares to it, and Activity keeps its name. An invite it redeemed stays used. Invites take a label, such as "for Anna"; their lifetime stays 7 days. The admin changes their own password in the page, and an account without one sets its first without a current password. Its **Status** shows how the service runs: schema version, Node, start time, memory (the process's, and the container's against its cgroup limit), open live notes and sockets, event sockets, the age and size of the last database snapshot, and the hour of the nightly save. The repos table adds each repo's health: unsaved files, last fetch, how it saves by itself and when that last failed. The plugin sends its version in the header `x-vault-colab-version` on every request, and the sessions table shows it per device, so a device on an old plugin is seen before a deploy that needs a newer one. Its **Activity** is the audit log, newest first and 100 at a time: logins and failed logins, setup links used, registrations, password changes and sessions ended; every admin action; vaults created, renamed, deleted and their repo set; repos connected, verified, changed and disconnected, and owners added and removed; shares offered, changed, stopped, left and added; peerings. An entry names the people and things by name, so it still reads after they are gone, and holds no secret: no password, token, code or note content. A failed login names the account only when it exists, since an unknown name may be a password typed into the wrong field. Entries go after 365 days. It never shows note content, invite tokens after their creation, or credentials. It logs in through `/login` and keeps its token for the browser tab only. A strict content security policy allows only its own script and stylesheet, and it renders every value as text. Revoking an invite, disabling an account and ending a session each take a second click, at least half a second after the first, so a double click never acts. Its files carry Hono's `secureHeaders` with that policy. Invites can also be created from the plugin.

**Vaults**

- After logging in inside an Obsidian vault, the plugin asks which of the user's vaults this is, or creates a new one. The choice is stored in `data.json`, so each device picks once per Obsidian vault.
- **An Obsidian vault syncs one vault for good** (ruled on 2026-12-13). Syncing another into the same folder would upload every note of the first one there, folders shared by others included. Going back to a vault synced before, with its notes gone from the folder, would delete them on every device, since the device still has its base. So the first sync writes down the vault in `data.json` (`syncedVault`, `synced-vault.ts`), and nothing else is taken while that one exists: **Choose** goes from the settings, a setup link that names another vault of the same user logs in but keeps this one, and a login to another account or service is refused before it replaces the session. The way to another vault is a new Obsidian vault. A service is known by its public key (`GET /federation/v1/about`), not its address, so it may move to another one, while a new service at the old address, whose ids start over and would match, counts as another. Once the vault was deleted at the service, its user may choose another: the device then drops all of `state/`, the recorded renames and the live bases first, and its files go to the new vault as on any first sync.
- A failed or refused login leaves the session the device has as it was: it runs on a client of its own until it worked.
- A vault without a root repo is allowed. Its own files stay on the device, and only its share mounts sync.

**Connecting a repo**

1. In the plugin's settings, the user enters the clone URL and branch, and optionally picks a vault to use it as root. The user becomes the repo's first owner.
2. **SSH (recommended):** the service generates an Ed25519 key pair for this repo and shows the public key. The owner adds it on their host as a deploy key with write access. Gitea, Forgejo, GitLab and GitHub all have deploy keys; on a plain SSH server it's an `authorized_keys` entry.
3. **HTTPS (alternative):** the owner pastes a username and token. The service can do anything the token allows, so the plugin asks for a token limited to this one repo.
4. The service clones the repo and pins the host's SSH key. To confirm write access, it pushes a probe ref `refs/vault-colab/probe` and deletes it again.
5. An empty repo is fine. The first sync from a vault that uses it as root becomes the `Initial import` commit.

**Co-owners.** Any owner can add another user as owner by username. Co-owners can use the repo as a vault root, share its folders and manage its credential, and their commits carry their own names. Owners are equals: any of them can remove any other, the one who connected the repo included. And because `.obsidian/plugins/` syncs like every other folder, an owner, like anyone with push access on the host, can change the plugin code that Obsidian runs on every other owner's devices. The plugin says so and asks before it adds an owner. An owner can change the URL, rotate the key, or disconnect the repo at any time, from the plugin's **Manage this vault's repo** (also in its settings), which also sets the size alert step and adds or removes owners. Disconnecting needs every share of the repo stopped first, so recipients get the usual clean-up at their next sync. Removing the deploy key on the host cuts the service off.

## Data model

The service keeps eight tables in SQLite and one full bare clone per connected repo. Note content lives only in the Git repos and their clones.

Ids never come back. Every table whose ids the API hands out uses `AUTOINCREMENT`, so a deleted row's id is never given to a new one: the plugin keeps its sync state per mount id, and a device's HTTP cache may still hold answers for an old id. A vault moved to another repo gets a new root mount, and its first sync uploads the files instead of reading them as deleted remotely. Schema version 5 rebuilt the tables for this and started each one 1000 ids past its highest, for ids deleted before then.

**users**

| Column | Type | Notes |
| --- | --- | --- |
| `id` | integer | Primary key |
| `username` | text | Unique |
| `password_hash` | text | Argon2id; empty for an account without a password, which logs in by setup links |
| `author_name`, `author_email` | text | Used in every commit the user makes |
| `is_admin` | boolean | |
| `state` | text | `active`, `disabled` |
| `invited_by` | integer | References `users` |

**invites**

| Column | Type | Notes |
| --- | --- | --- |
| `token_hash` | text | Primary key, SHA-256 of the invite token |
| `created_by` | integer | References `users` (an admin) |
| `expires_at` | timestamp | 7 days after creation |
| `used_by`, `used_at` | integer, timestamp | Set when redeemed; an invite works once, by `used_at`, since `used_by` is cleared when its account is deleted |
| `label` | text | Optional, such as "for Anna", for the admin page |

**setup_codes**

| Column | Type | Notes |
| --- | --- | --- |
| `id` | integer | Primary key |
| `code_hash` | text | Unique, SHA-256 of the code in the setup link |
| `user_id` | integer | References `users`; the account the link logs in |
| `vault_id` | integer | References `vaults`, or null: the vault the device takes |
| `created_by` | integer | References `users`: the admin, or the user for a device of their own |
| `expires_at` | timestamp | 7 days after creation; 15 minutes for a user's own |
| `used_at`, `used_device` | timestamp, text | Set when used; a link works once |

**sessions**

| Column | Type | Notes |
| --- | --- | --- |
| `id` | integer | Primary key, names the session in the session list |
| `token_hash` | text | Unique, SHA-256 of the token |
| `user_id` | integer | References `users` |
| `device_name` | text | Sent by the plugin, shown in the session list |
| `client_version` | text | The plugin version the device last sent in `x-vault-colab-version`, for the admin page |
| `last_used_at`, `expires_at` | timestamp | 90-day sliding expiry |

**audit_log**

| Column | Type | Notes |
| --- | --- | --- |
| `id` | integer | Primary key; the admin page pages back by it |
| `at` | timestamp | Indexed; entries older than 365 days are deleted, at most once an hour |
| `actor` | text | Username of who did it, null for no one logged in |
| `action` | text | Such as `account.created`, `login.failed`, `repo.disconnected` |
| `target`, `detail` | text | What it happened to, and how, by name; never a secret or note content |

**vaults**

| Column | Type | Notes |
| --- | --- | --- |
| `id` | integer | Primary key |
| `user_id` | integer | References `users` |
| `name` | text | Unique per user |

**repos**

| Column | Type | Notes |
| --- | --- | --- |
| `id` | integer | Primary key |
| `url`, `branch` | text | Clone URL and branch |
| `auth_kind` | text | `ssh` or `https`; `none` only on a service started for tests (Development and testing) |
| `secret_enc` | blob | SSH private key or HTTPS token, encrypted with AES-256-GCM under the master key |
| `public_key` | text | SSH only, shown to the owners |
| `host_key` | text | Pinned SSH host key |
| `known_head` | text | Last head the service fetched or pushed |
| `size_bytes` | integer | Packed size of the clone after the last fetch or push, for the size alert |
| `size_alert_step` | integer | Bytes between warnings, default 1 GB |
| `state` | text | `unverified`, `ok`, `no_push`, `unreachable` |

**repo_owners**

| Column | Type | Notes |
| --- | --- | --- |
| `repo_id`, `user_id` | integer | Together the primary key: many users per repo, many repos per user |
| `added_by` | integer | References `users` |

**shares**

| Column | Type | Notes |
| --- | --- | --- |
| `id` | integer | Primary key |
| `repo_id` | integer | References `repos` |
| `path` | text | Folder in the repo, normalised, ends with `/` |
| `created_by` | integer | The owner who offered it |
| `recipient_id` | integer | References `users` |
| `mode` | text | `rw` or `ro` |
| `state` | text | `offered`, `active`, `broken`, `revoked` |
| `created_at`, `accepted_at`, `revoked_at` | timestamp | |

**mounts**

| Column | Type | Notes |
| --- | --- | --- |
| `id` | integer | Primary key, the id every sync call uses |
| `vault_id` | integer | References `vaults` |
| `kind` | text | `root` or `share` |
| `repo_id` | integer | Root mounts: the repo at the vault root |
| `share_id` | integer | Share mounts: the accepted share |
| `name` | text | Share mounts: the top-level folder name |

Constraints: a vault has at most one root mount, and only an owner of the repo can create it. A share mount's name is unique within its vault and can't match a top-level folder in the vault's root repo. A recipient can mount the same share into several of their vaults, but into each only once (`409 already_mounted`): two folders of the same files would sync against each other. There is at most one active or offered share per (`repo_id`, `path`, `recipient_id`).

**live_documents** and **live_grants** (Live co-editing)

| Column | Type | Notes |
| --- | --- | --- |
| `live_documents.id` | text | Primary key, the opaque document id |
| `live_documents.repo_id`, `path` | integer, text | The file in the repo; unique together |
| `live_grants.user_id`, `document_id`, `mount_id` | integer, text, integer | Together the primary key: the ids `POST /mounts/{id}/live` issued to a user, through which mount |
| `live_grants.issued_at` | timestamp | |

A grant only names the mount: when a connection opens a document, the mount's access rules run again, so a grant through a share that ended, or a mount that was removed, opens nothing.

**live_state** and **live_updates** (Live co-editing, crash safety)

| Column | Type | Notes |
| --- | --- | --- |
| `live_state.document_id` | text | Primary key, references `live_documents` |
| `live_state.base_sha`, `base_text` | text | The blob the document was last in step with, and its text |
| `live_state.snapshot` | blob | The document's whole Yjs state when it was loaded or last committed |
| `live_state.typed` | text | Bytes typed per user since the last commit, as JSON, for the author |
| `live_updates.document_id`, `user_id`, `data` | text, integer, blob | Every Yjs update since the snapshot, in order; `user_id` is empty for the service's own |

Both are emptied for a document once it is committed and closed.

**Clones.** One full bare clone per repo, with all history and blobs, at `clones/<repo id>.git` in the service's data directory. A device's upload ([Large files](#large-files)) waits in `uploads/` there only while it arrives, and the service empties that folder when it starts. Each clone also holds its repo's working copy, the changes synced but not saved ([Working copy and Save](#working-copy-and-save)), whose backup is a ref on the repo's host. A lost clone is fetched again, that ref included.

**Plugin state, per device.** The plugin keeps its state in its own plugin folder, `<config dir>/plugins/vault-colab/`: `data.json` (vault id, the vault it synced, settings such as the ignore list) and `state/`. The session tokens, the home one and those at peers, are in Obsidian's keychain as the entry `vault-colab-tokens`, not in `data.json`. Both are excluded from sync. The plugin's code files (`main.js`, `manifest.json`, `styles.css`) sync like any other file. `state/` holds:

- for each mount: the head commit as of the last sync, plus a map `path → {sha, size, mtime}`;
- for text files: a copy of the base content, so merges work offline;
- renames seen through the vault's `rename` event since the last sync.

## Service API

The plugin uses a JSON API of about twenty-five endpoints. Everything except registering with an invite and logging in needs a session. Each mount request goes through the path check in Access rules before the service touches a clone. Every answer carries `Cache-Control: no-store`: Obsidian's `requestUrl` goes through Chromium's HTTP cache, which would keep note contents on disk and replay a `410` for a revoked mount indefinitely.

| Method and path | Caller | Does | Git work |
| --- | --- | --- | --- |
| `POST /invites`, `DELETE /invites/{id}` | admin | Create an invite link, with an optional `label`, or revoke an unused one | none |
| `POST /register` | invite holder | `{invite, username, password, author_name, author_email}` creates the account | none |
| `POST /login`, `POST /logout` | any user | Create or end a device session | none |
| `POST /setup` | setup link holder | `{code, device_name}`: a session of the link's account, and the vault it names | none |
| `POST /setup-links` | any user | `{vault_id}`: a setup link for another device of their own, with its QR code, for 15 minutes; revokes their earlier unused ones | none |
| `GET /me` | any user | Profile, vaults with their mounts, repos owned, offered shares | none |
| `GET /users` | any user | Whom a folder can be shared with here: the other active accounts of this service, with username and author name, never an email. Refused to users of peers | none |
| `GET /sessions`, `DELETE /sessions/{id}` | any user | List my logged-in devices; end one, e.g. of a lost device | none |
| `PATCH /me` | any user | Change author name, email or password. A new password ends every other session of the account, here and at peers. An account without a password sets its first one without the current one | none |
| `POST /vaults`, `PATCH /vaults/{id}`, `DELETE /vaults/{id}` | vault's user | Create, rename or delete a vault. Deleting removes its mounts, never a repo. | none |
| `POST /repos` | any user | Connect `{url, branch, auth_kind}`; the caller becomes owner. For SSH it returns the public key. | none |
| `POST /repos/{id}/verify` | repo owner | Clone, pin the host key, probe push | `git clone --bare`, `git push` and delete of `refs/vault-colab/probe` |
| `PATCH /repos/{id}`, `DELETE /repos/{id}` | repo owner | Change URL, branch, credential or size alert step; disconnect, which is refused with `409 repo_shared` while any of its folders is shared | re-verify on change |
| `POST /repos/{id}/owners`, `DELETE /repos/{id}/owners/{user}` | repo owner | Add or remove a co-owner. The last owner can't be removed. | none |
| `PUT /vaults/{id}/root` | vault's user, repo owner | Set or clear the vault's root repo | none |
| `POST /shares` | repo owner | Offer `{repo_id, path, recipient, mode}` | `git ls-tree` to check that `path` exists |
| `GET /shares` | any user | Shares of repos I own, and shares offered to me | none |
| `PATCH /shares/{id}`, `DELETE /shares/{id}` | repo owner or recipient | Owner changes `mode` or revokes; recipient leaves | none |
| `POST /shares/{id}/mounts` | recipient | Mount into `{vault_id, name}` | `git ls-tree` of the vault's root repo, to reject a name clash |
| `PATCH /mounts/{id}`, `DELETE /mounts/{id}` | vault's user | Rename a share mount, or remove it from this vault | none |
| `GET /mounts/{id}/tree` | vault's user | `{head, files:[{path, sha, size}]}`, paths relative to the mount | `git fetch`, `git ls-tree -r -l <head> -- <path>` |
| `GET /mounts/{id}/blob/{sha}` | vault's user | Raw content, streamed, only if `sha` is in the mount's current subtree; with `?offset=&length=`, that part of it, at most 4 MiB | `git cat-file blob <sha>` |
| `POST /mounts/{id}/blobs/{sha}?size=&offset=` | vault's user, `rw` for shares | A piece of a file too large to go inline in a change, as raw bytes: `{received}`, or `{sha, size}` after the last ([Large files](#large-files)) | `git hash-object -w <file>` |
| `GET /mounts/{id}/tree` also answers `unsaved` | | The mount's paths that differ from the branch (Working copy and Save) | |
| `POST /mounts/{id}/changes` | vault's user, `rw` for shares | Apply changes to the working copy, returns its new `head` | see below, without the push |
| `POST /mounts/{id}/save` | vault's user, `rw` for shares | Commit the mount's unsaved changes to the branch: `{head, saved, commit}`; with `{paths}`, only those | fetch, build, `git push` |
| `GET /mounts/{id}/unsaved` | vault's user | The mount's unsaved files: `{path, change, old_sha, new_sha, old_size, new_size, changed_by}` each (Reviewing before a save) | `git diff-tree` |
| `POST /mounts/{id}/revert` | vault's user, `rw` for shares | `{paths}`: put these unsaved files back as on the branch, for every device: `{head, reverted}` | build the working copy |
| `GET /vaults/{id}/heads` | vault's user | Each mount's working-copy `head` and `unsaved` count, for automatic sync | fetch at most every 60 s |
| `POST /mounts/{id}/live` | vault's user | `{path}` of a Markdown note in the mount: `{id, mode}`, its live document's id, and `ro` for a read-only share (Live co-editing) | none |
| `GET /live` (WebSocket) | vault's user | The live documents, through Hocuspocus | see Live co-editing |
| `GET /events` (WebSocket) | any user | Tells devices which mounts' working copies moved, so they sync (Events) | none |
| `GET /admin` | anyone | The admin page; it logs in through `/login` and needs an admin | none |
| `/admin/…` | admin | JSON for the page: `invites`, `users` (create, change, delete, disable, enable, `setup-links` for one, with `reset`, `vaults` for one), `vaults/{id}` (rename, delete while empty, `root`: set a repo the admin owns, making the user its co-owner, or clear it), `setup-links` (list, revoke), `sessions` (end), `overview` of vaults, repos and shares, `status`, `audit` (`?before=<id>` for older entries) | unsaved count per repo, no fetch |

Root mounts and share mounts have ids from the same table, so every sync call looks the same.

**Commit request**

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

**How the service commits**

A device's changes go into the repo's working copy, through the steps below without the push; a save pushes ([Working copy and Save](#working-copy-and-save)).

1. Add the share's path prefix to every path, and take the repo's lock. One commit per repo runs at a time.
2. `git fetch`, then check that each `sha` matches the blob now at its path, and that a `create` path is free. Any mismatch returns `409` with the paths involved, and the plugin syncs again.
3. Build the commit without a working tree: `git hash-object -w` for new content (an uploaded file is in the clone already), then a temporary index (`GIT_INDEX_FILE`) read from the head and changed with `git update-index`. Then `git write-tree` and `git commit-tree`. Git runs with `GIT_LITERAL_PATHSPECS=1`, so a note named `:idea.md` or `[draft] *.md` is that file, never a pathspec.
4. Set the author to the editing user's name and email. Set the committer to `Vault Colab <noreply@<service host>>`. The message reads like `Anna: 4 files via Vault Colab`.
5. Push with the repo's credential, never with force. If the host rejects the push because someone else pushed in between, go back to step 2, up to three times.
6. Store the new head in `known_head`, update `size_bytes`, and return the head.

The plugin sends at most 50 changes or 8 MiB of inline content per request, and splits larger change sets into several requests. A file larger than 1 MiB goes as an upload instead, which counts toward neither. The service reports these limits in `GET /me` as `limits` (`max_commit_bytes`, `max_inline_bytes`, `max_piece_bytes`, `max_changes_per_commit`, `max_file_bytes`), and the plugin follows them.

**Large files** (built on 2026-12-11, in pieces since 2026-12-12; the tests on the devices are in [large-files-plan.md](large-files-plan.md)). A change's new content comes inline as base64, or as `blob`: the sha of a file the same user uploaded raw to the same repo in the last hour. JSON and base64 would make the service hold a file in memory a few times over; an upload never sits in its memory whole. A file above 1 MiB (`max_inline_bytes`) is uploaded, in pieces of 4 MiB (`max_piece_bytes`), and one above 4 MiB downloaded in such pieces: Obsidian's `requestUrl` runs out of memory on phones and tablets somewhere between 16 and 50 MiB in one request. The sha names the transfer both ways, so there are no transfer ids, and one that broke off goes on where it stopped.

- **Sending.** `POST /mounts/{id}/blobs/{sha}?size=&offset=` takes a piece. `200 {received}` asks for the next one, `201 {sha, size}` says the file is whole and a change may name it. `409 upload_offset` with `received` says where to go on: after a break, a restart of the service, or an answer that got lost; the service reads the unwanted piece to its end first, or the device would see a cut connection instead of the answer. `409 upload_mismatch` means that what arrived has another sha, and it is dropped. The plugin hashes the file again before it sends it: changed since the scan, it waits for the next sync. Small changes go first and large files after them, so a note does not wait for a video; only deletions wait for the first large file, since alone they could empty a shared folder, which the service refuses.
- **The service** adds the pieces to a file under `uploads/`, cuts a piece that broke off back off, and stores the whole with `git hash-object -w <file>` under the repo's lock. Git reads the file from disk, which it would not do from stdin. An upload nobody goes on with, or names, ends after an hour; a restart ends all of them. A body that breaks off is answered `400 cut_off`, for the access log only, and one that stands still `408 upload_stalled`.
- **Only one's own upload.** A change may name only a blob its user uploaded, never one that is merely in the clone: a sha alone, learned elsewhere, would otherwise copy a file from outside a shared folder into it. So an upload is never called done because the clone has the blob, either. A change naming one the service doesn't hold, as after a restart, answers `409 upload_missing`, and the plugin syncs again, which uploads it again.
- **Receiving.** `GET /mounts/{id}/blob/{sha}?offset=&length=` answers a part. Git cannot seek, so the service reads a blob from its start for every piece: little for 100 MiB, but minutes of work for 500. The pieces gather in `state/incoming/<mount id>/<sha>`, which never syncs. Only a file that is whole, and has the right sha when read back from disk, moves into the vault; a damaged one is fetched once more.
- **Taking its place** (`sync/incoming.ts`). Obsidian's `rename` replaces no file, so the old one moves aside first and its path is empty for a moment. Obsidian closed right then, the next scan would see a deletion and send it to everyone. So a note in the same folder says what is under way, from before the first move until the new base is on disk, and every sync begins by finishing or undoing what a note tells of. Tests stop a sync after each of its steps. Tabs that showed the old file go empty, and the plugin opens the new one in them.
- **The plugin holds a large file whole** while it hashes or sends it, which 100 MiB on a phone allow. It never merges one, and moves or copies it on disk instead of through memory, as for a conflict copy.
- **On the way,** the status bar says `sending talk.mp4, 40%`; a phone or tablet shows a notice.
- A peer's user sends to the service the folder is at, through the federation session, as for any other change.

**Fetching.** The service fetches before tree reads at most once every 60 seconds per repo (`VAULT_COLAB_FETCH_INTERVAL_MS`), and before every save. A push from any other Git client therefore shows up at the next sync like any other remote change. Nothing fetches while no device asks: with devices idle and no live note open, that is their 5-minute sync, and **Sync now** within the interval answers from the last fetch. After each fetch, the service records the packed size from `git count-objects -v`. The blob check (Access rules, step 5) reuses the subtree that the tree read listed at the same head, so the blob reads of a sync list the tree once per head, not once per file.

## Sync algorithm

A sync, automatic or from **Save** or **Sync now**, runs a three-way comparison per file and per mount of the current vault, against the working copy (Working copy and Save). It covers the root mount first, then each share mount in name order. One mount failing doesn't stop the others.

1. **Scan local.** List every file under the mount's folder through Obsidian's file-system adapter (`app.vault.adapter.list`, recursively), because the vault API hides dot-folders such as `.obsidian/`. For the root mount, skip share-mount folders and the plugin's own `data.json` and `state/`. Normalise each path to NFC. Hash each file as a Git blob, `sha1("blob <size>\0" + content)`. If size and mtime match the base, reuse the base hash.
2. **Read remote.** `GET /mounts/{id}/tree` returns `head` and the remote hashes.
3. **Classify.** Compare base B, local L and remote R for each path, using the table below.
4. **Pull.** Download changed blobs and write them through the adapter. Right before a file is overwritten or deleted, and after its download, its size and time are compared with the scan's (`mustBeUnchanged`): if it changed meanwhile, nothing is written and the run starts over, so what was typed goes through the merge like any edit. The same holds for a merge and a conflict copy. Until 2026-12-12 a pull checked before the download and a merge not at all, and text saved during a download was lost. Text still only in an open editor is merged by Obsidian when the file changes under it. Each pulled file updates its base immediately. A blob the service no longer has in the mount (`404 blob_not_in_mount`) changed again in the working copy after the tree was read, which happens often while others type: in both cases the file is skipped, the rest of the run goes on, and the run starts over from step 1, up to three times; after that it ends without an error and leaves its head unrecorded, so the next event syncs again.
5. **Push.** Send every local change of this mount in one `POST /mounts/{id}/changes`, with the expected remote `sha` on each update, rename and delete.
6. **On 409,** go back to step 2. Pulled files are already recorded, so a retry only redoes what is left. After three retries, stop with a notice.
7. **On success,** store the new `head` and set the base of every pushed file to what was pushed.

| Local (L vs B) | Remote (R vs B) | Action |
| --- | --- | --- |
| unchanged | unchanged | nothing |
| changed | unchanged | push update |
| unchanged | changed | pull |
| changed | changed, R = L | record as base |
| changed | changed, R ≠ L | merge (Conflict handling) |
| deleted | unchanged | push delete |
| unchanged | deleted | delete local |
| deleted | changed | pull: an edit wins over a delete |
| changed | deleted | push create: an edit wins over a delete |
| deleted | deleted | drop the base |
| new, no base | absent | push create |
| absent, no base | new | pull |
| new, no base | new, R ≠ L | merge with an empty base |

**Renames.** The plugin records the vault's `rename` events between syncs. If the old path's remote file is unchanged, the rename goes out as a `rename` op and history keeps the file's identity. Otherwise it falls back to a delete plus a create. A move between two mounts is always a delete in one and a create in the other. A mount whose sync fails or pauses keeps its recorded renames for the next run, and so do renames that happen while a sync runs.

**Config folder.** `.obsidian/` syncs like any other folder, including themes, snippets and every plugin's code and `data.json`, except the plugin's own `data.json` and `state/`. Obsidian reads most settings and plugin code only at startup. When a sync pulls anything under `.obsidian/`, the plugin offers to reload Obsidian, once while the question is open, and without holding up later syncs: a phone may leave it unanswered for hours.

**First sync on a device.** No base exists yet, so every file is new on both sides. Files with equal hashes become the base, and differing files go through the merge, except in the config folder: there the vault's version replaces the device's, without a conflict copy, and a notice names the files (ruled on 2026-12-11). A device joining a vault takes its settings and plugins. Its own are the defaults Obsidian, BRAT and the plugin wrote on a fresh install, or another vault's, and a conflict copy of each (`app.json`, `community-plugins.json`, a plugin's `main.js` of another build) would reach every device and the repo. Files only the device has, such as BRAT's folder, still go up. Notes keep the merge and the conflict copies: they are work. An empty repo makes it a plain upload, committed as `Initial import`. Each device keeps its own base, so a user with a laptop and a phone is two clients of the same mount.

**Feedback.** A status bar item shows the last sync time and counts (pulled, pushed, conflicts). A notice lists files that need attention.

## Conflict handling

Text files are merged automatically when the edits don't overlap. Everything else ends in a conflict copy, so nobody's work is lost. Since sync is manual, two people editing the same note between syncs is common, so this path is core, not a rare case.

- **Text files** (`.md`, `.txt`, `.canvas`, `.base`, `.csv`, `.css` and `.json`, in `sync/merge.ts`): a three-way line merge of B, L and R, using a diff3 implementation such as `node-diff3`. A clean merge is written locally and pushed as an update with `sha` = R.
- **Overlapping edits:** the remote version stays at the path. The local version is saved as `<name> (conflict <date> <user>).<ext>` next to it, and both are pushed. That way the other side sees the conflict too.
- **`.canvas`** merges card by card first (ruled on 2026-12-09, `mergeCanvas` in the shared package): the `nodes` and `edges` arrays three-way by `id`, each card field by field, and other top-level keys whole. Two people who each add a card keep both, which a line merge can't, since Obsidian writes one card per line and both change the comma on the line before theirs. One moving a card while the other edits its text keeps both. An edit wins over a delete; edges to a deleted card go. Only the same field of the same card changed differently on both sides gives up. The result keeps the local file's layout: Obsidian's, with one card per line, or plain JSON with its indent. The plugin falls back to the line merge below when the card merge gives up; the service, when the branch moves under an unsaved canvas, merges by card only.
- **Other JSON:** after a clean line merge, the result must pass `JSON.parse`, or it falls back to a conflict copy.
- **`.base`:** Bases are YAML. After a clean line merge, the result must pass Obsidian's `parseYaml`, or it falls back to a conflict copy. The plugin hands `parseYaml` to the sync engine, which stays free of Obsidian imports.
- **Binary files,** and any file above 4 MiB: never merged. The remote wins at the path, and the local version becomes a conflict copy.
- **Edit against delete:** the edit wins (table in Sync algorithm). The deleted file reappears with the edit.

**Workspace files.** `.obsidian/workspace.json` and `workspace-mobile.json` change with every click and differ per device, so they are on the ignore list by default (Rules for edge cases) and don't sync at all. On a device that takes them off the list, they never produce conflict copies: the local version wins and is pushed.

Conflict markers (`<<<<<<<`) are never written. They break the rendered note and JSON files.

**Resolving a conflict.** **Show conflicts**, and **Resolve conflict** in a copy's file menu, open a view of its own (`obsidian/conflict-view.ts`, the logic in `conflicts.ts`, the looks in `styles.css`). It finds the original from the copy's name (`parseConflictPath`) and compares the two line by line, with the differing words marked, since a paragraph is one line in Markdown. No base is left by then, so every difference is a change to choose: original, copy or both. The sides are not called mine and theirs: the copy may be someone else's, or both one's own from two devices. Nothing is chosen beforehand, so no text goes unseen. Columns stack by the view's own width, not the window's, which covers phones, side panes and splits.

- **Done** writes the result, then deletes the copy, in that order, so a failure in between loses nothing. It first saves open editors of both files and reads them again, and writes nothing when either changed since the choices were made; the view then shows the new state and keeps the choices for changes that are still there. The edit and the deletion sync like any other change, and a live note takes the result live.
- **Canvases, Bases and JSON** offer no "both", and Done waits while the chosen lines don't parse.
- **Pictures, PDFs, text that is not UTF-8 and text above 1 MiB** get a choice of one version.
- **Original gone:** the copy takes its name, or goes. **Read-only share:** only the copy can go.
- Copies in hidden folders, such as `.obsidian/`, are not listed, as Obsidian does not count them among the vault's files.

The owner can always restore an older version from the repo's history on their Git host.

## Access rules and security

The service enforces every access rule itself and holds the only credentials. Recipients never get a credential for the owner's repo, or its address. All reads and writes go through the service's clone, after the checks below. Steps 2 to 5 live in one module, `domain/mounts.ts`, with tests of their own (`test/mounts.test.ts`); every route that reads or writes notes goes through it.

**Per request**

1. Look up the session from the bearer token. No session, an expired one, or a disabled account gives `401`.
2. Resolve the mount. It must belong to one of the caller's vaults. A root mount also requires the caller to be an owner of its repo. A share mount requires the share to be `active` with the caller as recipient. Anything else gives `404`, so nobody can probe other mounts or shares.
3. Writes on an `ro` share give `403`.
4. **Path check** on every `path` and `from_path`:
    - reject empty segments, `.` or `..`, a leading `/`, a backslash, NUL, and any segment named `.git`, or that HFS+ or Windows takes for it (invisible characters in it, dots or spaces after it, `.git::…`, `git~1`);
    - normalise to NFC;
    - prefix with the share path, and confirm the result still starts with it;
    - for a root mount, reject paths inside the vault's share-mount folders.

    The same check applies to every path the service reads from a tree. Anyone with push access to a repo can write tree entries named `..` or `.git`, and many hosts accept them; such an entry would reach a recipient as `../file`, outside the shared folder. The service leaves them out of every tree and blob read, and the plugin checks every path again before it touches the disk, naming any it refuses after the sync.
5. For a blob read, the requested `sha` must appear in the mount's subtree at the current head.
6. Inside one mount, reject two paths that differ only in letter case. macOS and Windows can't hold both. The answer is `409 case_collision` with both paths; the plugin leaves those paths out of that sync, syncs everything else, and names them in a notice.

**What a recipient can and can't see**

| Can | Cannot |
| --- | --- |
| Current files under the shared folder | Commits, messages, authors, diffs, older versions |
| The owner's username and the shared folder's name | Any other path in the owner's repo, or where the repo is hosted |
| That `head` changed between syncs | Who else the folder is shared with |

**Who sees whom.** The share dialog suggests recipients, so every user of a service can list its other active users, username and author name (2026-12-12), as peers could before; a remote user cannot.

**Credentials**

- The service holds push access to every connected repo, which makes it the most valuable target in the system. Credentials are encrypted at rest with a master key from the deployment's secrets, never stored next to the database.
- SSH deploy keys are the default because each one opens a single repo. An HTTPS token reaches whatever its owner allowed, so the plugin asks for one limited to that repo.
- A credential never follows a repo to another host on its own. Any owner can change the URL, so moving an HTTPS repo to another scheme, host or port needs a username and token in the same request; otherwise a co-owner could collect a token another owner pasted. An SSH deploy key may follow, since authenticating with it does not reveal it.
- The service pins each host's SSH key on first connect, and stops with `unreachable` if it changes.
- A repo URL is refused when git could read it in another way than the service: with a backslash, spaces, `?` or `#`, as `helper::address`, or with a username in an HTTPS URL, whose token would be stored and logged as it is. Git may use only the repo's own protocol.
- What went wrong with a repo's host names the host and the repo, so a share's recipient gets only the error's code.
- The service never force-pushes, so it can't erase history, even with a credential that would allow it.
- A recipient's edit uses the owner's credential, but only through a commit the service built and path-checked. The recipient can't run arbitrary Git commands with it.

**Trust boundaries**

- TLS ends at Caddy. Connections to Git hosts use SSH or HTTPS.
- A repo's host may not be a private address (loopback, private ranges, link-local, unique local), unless the admin lists it in `VAULT_COLAB_PRIVATE_GIT_HOSTS`: an owner could otherwise make the service connect to what only it reaches, and read the error back. Adding a repo or changing its URL checks what the URL says; a verify also checks every address the name resolves to. An IPv6 address that stands for an IPv4 one counts as that one. Git follows no HTTPS redirects. Not covered: a name that resolves differently after the verify.
- The service operator can read every connected vault. This is accepted (Non-goals).
- Revoking a share takes effect on the recipient's next request, since every call checks the share state.
- Rate limits, as token buckets that allow a burst up to the limit and refill over a minute: 60 commit requests and 600 other requests, uploads among them, per user and minute; `/login`, `/register` and `/setup` 10 attempts per minute per client address, and `/login` 10 per username, as does changing one's password. An IPv6 client counts by its /64 network, since one connection has at least that many addresses. Over a limit the answer is `429 rate_limited` with `Retry-After`. The plugin waits and retries, so a large first sync slows down instead of failing. Behind Caddy the client address is the last `X-Forwarded-For` entry (`VAULT_COLAB_TRUST_PROXY=1`). The buckets live in memory.
- What a client can make the service hold in memory before it has logged in is limited, since the container has 256 MiB: 100 WebSockets and 100 unfinished request bodies of at most 64 KiB per client address, and 256 KiB per `/live` socket until its first document is authenticated. The limits are per address, so many addresses together can still exceed the memory; the container then restarts. After a login, changes under way hold at most two of the largest bodies at once, for all users together; the plugin waits out the `429`.
- Files on their way: 6 downloads and 16 uploads at once per user, 12 and 32 for all together; over that `429`, which the plugin waits out. A transfer that stands still for 30 seconds ends (`http/transfers.ts`), since a phone that loses its network often closes no connection: its download would hold a git process and about 4 MiB for good, and its upload would keep the next try for the same piece waiting. Measured on 2026-12-12 in the image with 256 MiB: 64 downloads nobody read ended the service, and so did 280 unfinished uploads; with the limits, 280 of either leave it at about 150 MiB.
- Maximum file size: 25 MiB by default, set with `VAULT_COLAB_MAX_FILE_MB` (1 to 2048). The service holds no file larger than 1 MiB whole in memory ([Large files](#large-files)), and every git it runs gets `core.bigFileThreshold` at 1 MiB, so git stores, packs and pushes such a file as a stream instead of holding it about twice over to look for deltas. Measured on 2026-12-11 in the image: a 100 MiB file's upload added 15 MiB over idle, its read 26 MiB, and its save next to nothing in the service's own processes; a 700 MiB file's upload, read and save went through within the 256 MiB limit, each under 30 MiB over an idle 97 MiB. On the home server, a Raspberry Pi, 75 minutes of testing on 2026-12-12 (three devices live, uploads, GitHub) peaked at 133 MiB and ended at 89 MiB. In pieces, measured on 2026-12-12 with the same limit: five devices reading a file of 500 MiB at once, after it was uploaded, left the service at 191 MiB of its own. The devices bound the maximum: the plugin holds a file whole while it hashes and sends it, tried with 100 MiB on a phone and an iPad.
- Request bodies: 64 KB, except for a commit, whose limit is 8 MiB as base64 plus 1 MiB for the JSON around it, and an upload, whose limit is the maximum file size. Both get their limit only after the session check, so a client without a session can't make the service buffer more than 64 KB. A larger body is refused with `413 body_too_large` as soon as it passes the limit, or at once when its `Content-Length` says so (Hono's `bodyLimit`). An upload is counted as it streams to disk instead (`413 file_too_large`), since Hono's `bodyLimit` holds a body without a `Content-Length` in memory to count it.

### On the public internet

Reviewed on 2026-12-12 as an attacker from outside, a user who means harm, a hostile peer and a hostile Git host would try it, against the code and throwaway instances. What was wrong is fixed and has a test, most of them in `test/survives.test.ts` and `test/security.test.ts`.

**What holds**

- Without a session a client reaches the login, `/register`, `/setup`, the admin page's files, `/healthz` and the federation routes, and nothing else; every request of the admin page needs an admin.
- Passwords are Argon2id with OWASP's minimum profile, and a login takes as long for an unknown name or an account without a password as for any other. Session tokens have 256 random bits, invites and setup codes 192; the database holds only their SHA-256, looks them up by it, and a code works once.
- A new password, or ending a device's session, also ends the setup links the user made, so a lost device can't use one to come back.
- The admin page runs only its own script (`default-src 'none'`), can't be framed, renders every value as text, and keeps its token in `sessionStorage`. The API sends no CORS headers.
- No token or code is ever in a URL the service is asked for, so none is in an access log.
- The service's clones are bare, so nothing of a repo is checked out or run.

**What the deployment has to do**

- Caddy forwards everything except `/admin` and `/admin/*`, which answer only from the LAN or a VPN. The plugin uses none of them.
- `VAULT_COLAB_TRUST_PROXY=1`, and the service's own port reachable by Caddy only. Whoever reaches it directly picks their own `X-Forwarded-For`, and with it a way around every limit per address.
- The container as `compose.yaml` has it: read-only, `/tmp` in memory, no capabilities, `no-new-privileges`, a limit of processes. The smoke test runs it so.

**What is accepted**

- Someone who knows a username can use up its 10 logins a minute and keep its owner from logging in with the password. Devices already logged in are not affected, and a setup link still works.
- Invited users are trusted not to fill the disk or the memory on purpose: there is no storage quota, and one may have 20 sockets with 50 live notes each.
- A failed login is an entry in the audit log, kept for a year: about 15,000 a day from one address at most.
- Whoever administers the Docker host reads the master key from the container's environment.
- A name that resolves to a private address only after the verify (above).

## Rules for edge cases

Each rule picks the simpler option, so there are fewer states to get right.

| Situation | Rule |
| --- | --- |
| What can be shared | Folders only, never single files, never a repo's root. |
| Nested shares | Within one repo, active share paths can't contain each other. The same folder can go to several recipients. |
| Re-sharing | Not possible. The plugin offers **Share folder…** only inside a root mount whose repo the user owns, and nothing in the menu of a folder inside a shared one. |
| Mount name clash | The name can't match an existing top-level folder in the vault's root repo or another mount in that vault. Both the plugin and the service check. |
| Mount name is a dot-folder | Refused. A mount named `.obsidian` would drop the shared notes into the config folder and stop the root mount from syncing it. |
| Recipient renames the mount folder | The plugin sees the rename and updates the mount's name through `PATCH /mounts/{id}`. Nothing moves in the owner's repo. The plugin takes the new name itself at once, before the service answers: a live note in the folder follows the rename straight away, and with the old name it would belong to the vault's own repo, as a new and empty document there, which would empty the editor. If the service refuses, the old name comes back and the folder is renamed back. |
| Owner renames or moves a shared folder | The plugin blocks it in Obsidian with a notice to unshare first. If it's done outside Obsidian, the share becomes `broken` at the next commit or tree read that sees the folder missing. A recipient's tree read then answers `409 share_broken` instead of an empty list, so their sync pauses and changes nothing locally. The owner's plugin names the broken share after each sync. The share is `active` again as soon as the folder is back at its path; otherwise an owner stops sharing it. |
| Owner deletes the shared folder | Same as a missing path: `broken`. |
| Recipient deletes every file of a share | Refused with `409 would_empty_share`. Git has no empty folders, so the shared folder would vanish for everyone and read as broken. |
| Share revoked or left | On the next sync, a mount with no unsynced changes is deleted locally. One with local changes is renamed to `<name> (unshared)` and becomes part of the vault's own content. |
| Excluded from sync | `.git/`, the plugin's own `data.json` and `state/`, Finder's `.DS_Store`, which between two Macs only produces binary conflict copies, and the device's and the repo's ignore lists. Everything else syncs, including `.obsidian/` and `.trash/`. |
| Ignore list | A setting per device (ruled on 2026-12-08), one pattern per line, in a subset of `.gitignore`'s syntax: a name without a slash matches a file or folder at any depth, one with a slash a path from the vault's root, and a trailing slash a whole folder; `*` and `?` match within a name and `**` across folders; letter case doesn't matter, and `!` is not supported. A matching vault path is left alone in both directions: never uploaded, pulled, deleted or live, and the copy in the repo stays as it is. A device that takes a path off the list syncs it from then on like a new device would. The default list holds the two workspace files. |
| Repo's ignore list | A setting per repo for its owners (ruled on 2026-12-09), in **Manage this vault's repo**, in the same syntax against repo paths: paths the working copy never takes from anyone. The service drops changes to them, and refuses them a live document (`409 ignored`). `GET /mounts/{id}/tree` answers the list as `ignore`, turned into mount paths, and devices leave those paths out as if on their own list. For a share mount, patterns outside the shared folder are left out and the folder's path is stripped from the rest; where a pattern can't be turned exactly, as for a `**` or a name that matches a folder above the share, the device ignores more, never less, so it never sends what the service drops. Files already in Git stay there, and a device leaves them alone. Schema version 11 adds `repos.ignore`. |
| Workspace files | `.obsidian/workspace.json` and `workspace-mobile.json`: on the ignore list by default. Off it, the local version wins, never a conflict copy. |
| Empty folders | Not synced, since Git doesn't track them. When a sync deletes the last file in a folder, as after a rename on another device, the folder goes too, and so do the parents that leaves empty, up to the mount's own folder, which stays. A folder that was empty before stays, and so does one with anything else in it, such as an ignored file; only a `.DS_Store` doesn't count. It goes right after the deletion, before the run's downloads: where letter case doesn't count, `notes` renamed to `Notes` would otherwise keep its old name here, and this device would rename it back for everyone. |
| Line endings | Bytes are stored as they are, with no conversion. |
| Text that is not UTF-8 | Synced as bytes like any file, but never merged. A text file that isn't valid UTF-8, such as an old UTF-16 CSV, ends in a conflict copy when two sides change it. |
| Symlinks and submodules in a repo | Left out of the service's tree listing, so they never reach a device. What the plugin does with a symlink inside a vault is untested. |
| Executable bit | A new file is committed without it (`100644`). An existing file keeps its mode through updates and renames, so a script made executable with another Git client stays executable. |
| Large files | Files over the service's maximum file size (25 MiB by default, a server setting) are skipped, with a notice that names the limit, in repos with Git LFS too ([Git LFS per repo](#git-lfs-per-repo-proposal), not built yet). A device can set a lower limit of its own (**Largest file this device syncs**, ruled on 2026-12-09), for a phone that skips videos and big PDFs: it then neither pulls nor sends larger files, leaves them where they are, and names them after a sync. The config folder (`.obsidian/`) is spared, so that plugin updates and settings still reach the device: there only the service's limit applies. |
| Repo grows large | Every owner gets a warning in the plugin each time the repo's packed size passes another step: 1 GB by default, set per repo. Nothing is blocked. |
| Owner pushes from another Git client | Allowed. The next fetch picks it up, and every plugin sees it as a remote change. |
| History rewritten (force push) | After every fetch, for tree reads and commits alike: if the stored head is no longer an ancestor of the fetched one, the service logs it, notes it in the repo's `state_detail` for its owners, and takes the new head. Plugins see the difference as remote changes, and local edits merge as usual, so every device deletes the files the new history dropped. The note names them, the first five by name, and the old commit that still has them; each owner's plugin shows it once per device, in a notice that stays until clicked. Ruled on 2026-12-09: no pause until an owner accepts, as a verify asks for a moved repo. |
| Branch deleted on the host | Once the service has seen a head, a fetch that finds the branch gone keeps the stored head and the working copy as it is: devices sync on against the working copy, and saves answer `409 branch_missing` until the branch is pushed back or an owner sets another branch, which keeps the unsaved changes. Taking the missing branch as empty would read as "every file was deleted" and empty every device, and a save would start the branch over with only its own files. |
| Push access lost | Key removed or token expired: the repo becomes `no_push`, and commits to it answer `no_push`. Syncs of it, by owners and recipients, only pull: the local changes keep their old base and go out at a later sync. The notice names the repo's URL to an owner, with what to fix, and only the owner's username to a recipient. It lasts until an owner fixes the credential and verifies the repo. If fetching fails too, it becomes `unreachable`. |
| Repo moves to another host | An owner changes the URL. The service clones it again and checks that the stored head is in the new history. If not, the verify answers `409 history_mismatch`, the repo stays `unverified` and nothing syncs with it, until an owner confirms with `accept_history`. The plugin asks, saying that files missing from the new history are deleted on every device. An empty repo at the new URL answers `409 history_missing`, with no override, because taking it would empty every device: the old history is pushed there first, or the repo is connected as a new one. After a proper move recipients notice nothing. |
| Owner removed from a repo | Their vaults lose the root mount for it. Local files stay on their device. The last owner can't be removed. |
| Vault without a root repo | Allowed. Its own files stay on the device, and only its share mounts sync. |
| Offline | Sync fails with a notice and changes nothing. Local edits wait for the next run. |

## Deployment

The service is one small container on the owner's server, deployed for example by an Ansible role. No Git host needs any setup beyond each repo's deploy key. The server's disk holds a full clone of every connected repo, all history and blobs included.

- **Role** `vault_colab`, with every variable prefixed `vault_colab_`. The stack lives in `/srv/vault_colab`: the SQLite database, its snapshot in `backup/` and `clones/`. A plain copy of the live database, which runs in WAL mode, can be unusable if it is taken while the service writes. So the service writes a consistent snapshot to `backup/vault-colab.sqlite` itself, using SQLite's online backup: at startup and then every hour. Each snapshot is checked and renamed into place, so a reader sees either the previous copy or the new one. `node src/backup.ts` writes one on demand. The snapshot goes into the server's backups, never the live file. The clones stay out, since they are caches and the repos themselves live on their hosts.
- **Image:** built from the repo's `Dockerfile`: Node.js 24.22.3 on Debian trixie (slim), pinned by tag and digest, with `git`, `openssh-client` and `tini`. It runs as an unprivileged user, keeps the database and `clones/` in the volume `/data`, and checks `/healthz` itself. On SIGTERM it finishes requests in flight and closes the database. The role builds it on the server at each deploy, and no registry holds it (ruled on 2026-12-09).
- **Node built-ins:** the service needs no native modules, because it uses `node:sqlite` and `crypto.argon2`. In the pinned Node 24.22.3, `node:sqlite` is at stability 1.2 (release candidate, since 24.15.0) and `crypto.argon2` (added in 24.7.0) falls under the stable `crypto` module; neither prints an experimental warning. `engines` asks for 24.15.0 or newer, `.node-version` pins 24.22.3 for development, and a test fails if either API starts warning after a Node update.
- **Network:** joins the reverse proxy's network, and Caddy serves the public name. Outbound traffic goes to each Git host over SSH (port 22, or a custom port such as Gitea's 2222) or HTTPS. A repo on a Gitea on the same server is reached by its public name, like any other host.
- **DNS:** one new record for the service's public name.
- **Secrets**, kept in the deployment's secrets, such as Ansible Vault: `vault_colab_master_key` (encrypts repo credentials; the vault is its backup, since a database restored without it holds only unreadable credentials) and `vault_colab_admin_password` (the first admin).
- **Limits:** `mem_limit` 256m to start, for a server without swap. Fetches of large repos may need more, and so does a maximum file size above the default.
- **Monitoring:** the image's own `HEALTHCHECK` of `/healthz`, shown in `docker ps`, and the admin page's **Status**, which reads the container's memory from its cgroup. No uptime probe (dropped on 2026-12-09): devices report a service they can't reach.
- **Logs:** the container log has one line per answered request, `--> POST /mounts/3/changes 200 41ms`: method, path, status and time, never bodies or headers (Hono's `logger`). Health checks are left out.
- **Plugin releases:** GitHub releases of this repo's push mirror. A tag `plugin-<version>` runs `.github/workflows/release.yml`, which builds with `npm run release:plugin` (no source map) and creates a draft release with `main.js`, `manifest.json` and `styles.css`; publishing it makes it visible to BRAT, which devices install and update from. The community catalogue may follow.

## Working copy and Save

Ruled on 2026-12-08, after the first test with the service on a server, and built; tested against the service, not yet in Obsidian. Devices sync by themselves, and a commit happens only when someone saves.

**Why.** Before it, every **Sync now** was a commit, and so was every pause in a live note. A file reached the others only once both sides had run **Sync now**, so an image pasted into a live note was a broken link for everyone else until then, and half an hour of live typing left a commit every few minutes or faster.

**The working copy.** For each repo, the service keeps a working copy: the branch's files plus every change that was synced but not saved. It is like a checkout with uncommitted changes, held on the service and shared by every device of everyone with access. In the service's clone it is one commit at the ref `refs/vault-colab/work`, whose parent is the branch head and whose tree holds the working copy's files. Each change replaces that commit (`git update-ref`), so the ref always holds exactly one commit on top of the branch. The unsaved changes are the difference between the branch head and the working copy. The table `work_changes` records who changed which path since it was last saved. A repo gets its working copy, with nothing unsaved, the first time the service reads it.

**Syncing against it.** The sync algorithm stays as it is, with the working copy in place of the branch:

- `GET /mounts/{id}/tree` lists the mount's subtree of the working copy. It answers the working copy's commit as `head`, and the mount's unsaved paths as `unsaved`. A blob read checks the sha against that subtree.
- `POST /mounts/{id}/changes` replaces `POST /mounts/{id}/commit` and applies a device's changes to the working copy. The request is the same, the expected shas are checked against the working copy, and a mismatch answers `409` as before. The service builds the new working-copy commit with a temporary index as before, and pushes nothing to the branch. The `/commit` alias that kept plugins of an earlier version syncing is gone, as Upgrades rules (2026-12-11).
- Tree reads no longer fetch every time, since changes made through the service are in the working copy already. The service fetches at most once every 60 seconds per repo, and before every save, to see pushes from other Git clients. A host that can't be reached no longer stops syncing: devices keep syncing against the working copy, and only saves wait. The same goes for a branch deleted on the host: the working copy stays as it was, and saves answer `409 branch_missing` until the branch is back.

**Save.** `POST /mounts/{id}/save` commits the mount's unsaved changes to the branch as one commit:

1. Under the repo's lock, fetch, and move the working copy onto a moved branch head (below).
2. Take the unsaved paths under the mount: the whole repo for a root mount, only the shared folder for a share mount. A recipient's save includes the owner's unsaved changes in that folder, and nothing outside it. A read-only share can't save (`403`).
3. Build the commit: the branch head's tree with those paths as they are in the working copy, and the head as parent. Git detects renames by content, as for any commit.
4. The author is whoever changed the most bytes of those paths since they were last saved. Everyone else who changed one of them goes into a `Co-authored-by:` trailer, as with live notes. The committer is Vault Colab, and the message names the person who saved: `Anna: saved 4 files via Vault Colab`.
5. Push, never with force. If the push is rejected, go back to step 1, up to three times. Then give the working copy the new head as its parent (its tree stays the same), and clear `work_changes` for the saved paths.

A save with nothing unsaved under the mount answers `{"saved": 0}` and makes no commit.

**When the branch moves**, from a push by another Git client, the working copy follows the new head:

- A path with no unsaved change takes the new head's version.
- An unsaved path that the new head did not change keeps its unsaved version.
- An unsaved path the new head changed to the same content stops being unsaved.
- A path both changed is merged line by line when it is a `.md` or `.txt` file, with the branch's version as remote and the unsaved one as local. A clean merge stays unsaved. Otherwise, and for any other kind of file, the branch's version stays at the path, and the unsaved one becomes a conflict copy next to it, named for whoever changed it most, which is itself unsaved.
- An edit wins over a delete, either way round.

A force push, or a repo moved to another host, goes through the same steps against the new head; the other rules in Rules for edge cases stay.

**The plugin.**

- **Automatic sync** is a setting, on by default. The plugin syncs every mount of the vault:
    - 2 seconds after the last change that the vault's events report for a file outside live notes, or as long as the device's setting **Delay before sending changes** says (1 to 600 seconds);
    - a second after an event says the working copy moved (Events). While the events socket is down, the plugin checks every 30 seconds instead, with `GET /vaults/{id}/heads`, which answers each mount's working-copy head and unsaved count, and a mount this device has never synced counts as moved. A desktop window covered by another app keeps syncing, though macOS reports it as hidden; on a phone, the app syncs only in the foreground;
    - every 5 minutes in any case, for `.obsidian/`, whose changes the vault's events don't report;
    - at startup, when a vault is chosen or a repo connected, and when the app or the network comes back.

    One sync runs at a time. A change made while one runs starts another one after it, unless the sync wrote that file itself. An automatic sync shows a notice only for something it has not shown before, such as a new conflict copy; the status bar says when it last synced.
- **Save** is a command, and replaces Sync now on the ribbon. It syncs, then saves every mount of the vault that has unsaved changes, and shows in a notice what it saved. A user can put it on Mod-S in Obsidian's hotkey settings.
- **Sync now** stays as a command, to sync at once without waiting. With Automatic sync off, it and Save are the only ways to sync.
- **Obsidian version.** The plugin needs Obsidian 1.13.0 or later (`minAppVersion`, raised from 1.5.0 on 2026-12-11), for the APIs it uses without fallbacks: the keychain for its tokens (1.11.4), `getLanguage()` (1.8.7), the settings tab declared through `getSettingDefinitions()`, which Obsidian's settings search indexes, `ConfirmationModal` for confirmations, `setDestructive()` for buttons that delete or are hard to undo, and `Setting.setErrorMessage()` for a field's error below it (all 1.13.0). The version says nothing about the JavaScript engine, which comes with the installer on desktop and with the system's WebView on phones, so the fallback encoders stay (see Two encoders).
- **Language.** The plugin speaks the language Obsidian shows (`getLanguage()`): German for `de`, English otherwise (added on 2026-12-10). Its texts are keys in `packages/plugin/src/i18n/en.ts`, and `de.ts` has every key, which the type checker enforces and a test checks for the same `{placeholders}`. The service's own messages, such as an error the plugin passes on or a repo's `state_detail`, stay English.
- **Pause automatic sync**, for an hour or until resumed: commands, and the menu of a click on the status bar, which also holds Show unsaved changes, Sync now and Save. For a phone on a bad connection or a big reorganisation of files. The pause is per device, in `data.json`, and Sync now and Save still sync; the status bar says until when. Live notes stay live.
- The status bar shows the unsaved count after the time of the last sync, for example `3 unsaved`. Obsidian mobile has no status bar, so there the count shows in Save's notice.

**Live notes** go into the working copy instead of being committed. The service writes a live document's text into the working copy 2 seconds after the last edit, at most every 10 seconds while typing goes on, when the last editor leaves, and at shutdown. Devices that sync pick it up within seconds, and the bytes each person typed go into `work_changes`. Everything else in Live co-editing stays, with the working copy wherever it says Git or the branch. A document's base is its blob in the working copy, and "Git moved meanwhile" also covers a device's change to the same file that was synced into the working copy.

**Off the service's disk.** Unsaved changes are on the service's disk only, and the host it runs on may not be backed up. So the service pushes the working copy to the repo's host as `refs/vault-colab/work`: at most every 5 minutes after it changed (`VAULT_COLAB_WORK_BACKUP_MS`), at shutdown, and at startup for one that changed after its last backup. Each fetch brings the host's copy along as `refs/vault-colab-host/work`, which tells whether a backup is due. That one ref is pushed with force, because each working copy replaces the last one; the branch never is. When a clone is lost, the service fetches it again together with this ref and takes it as the working copy, so losing the disk loses at most the last 5 minutes of unsaved changes. Verifying a repo again, which clones it afresh, carries the old clone's working copy over. A new URL or branch leaves the clone as it is, the repo unverified and the unsaved changes in it, until that verify; so does a verify that fails, which puts the old clone back. A ref outside `refs/heads/` is already pushed by the probe push, and Git hosts' web pages don't list such refs. If a host refuses it, the working copy has no copy on the host, and `state_detail` tells the owners so.

**Saved automatically.** Changes nobody saved are saved by the service, with author and co-authors as above, and the message `Anna: 4 files saved automatically via Vault Colab`. When is set per repo by its owners, in **Manage this vault's repo** (`autosave` in `PATCH /repos/{id}`):

- `night`, the default: every night at 3:00 service time (the container's time zone, UTC unless `TZ` is set). `VAULT_COLAB_AUTOSAVE_HOUR` sets the hour for the whole service, and `off` turns the nightly save off.
- `idle`: once nobody changed anything for `autosave_idle_minutes` (10 minutes to a week, 2 hours by default), going by the newest `changed_at` in `work_changes`. A save that fails is tried again after 15 minutes.
- `off`: never; the changes wait for someone's save.

The service checks every minute. Schema version 10 adds both columns to `repos`.

**Workspace files** are on the ignore list by default (Rules for edge cases): with automatic sync, devices would overwrite each other's copy all the time, and both files would never stop being unsaved.

**Data model.** The working copy and the host's copy of it are refs in the clone, not columns. Schema version 6 adds the table `work_changes`: `repo_id`, `path` and `user_id`, together the primary key, plus `bytes` and `changed_at`. A clone is no longer only a cache: it holds the working copy, and the ref on the host is that copy's backup.

**What else changes.**

- Goals: "Sync runs when the user triggers it" becomes "Devices sync by themselves; a commit happens when someone saves".
- Conflict handling: two devices rarely edit the same file between syncs, since they sync within seconds of each other.
- The rate limit of 60 commit requests per minute counts changes requests and saves.
- Disconnecting a repo with unsaved changes is refused with `409 unsaved_changes`, since its clone, which a disconnect deletes, is where they are; an owner saves first.
- Push access lost, or a host that can't be reached: syncing goes on, and saves fail with `no_push` or `unreachable` until an owner fixes it.

### Reviewing before a save

Ruled on 2026-12-09 and built: Git's staging, diff and revert for the working copy, in Obsidian. **Save** stays one click and saves everything; the review is beside it.

- **The list.** **Show unsaved changes**, a command and in the status bar's menu, syncs and then lists the vault's unsaved files per mount: added, changed or deleted, who changed each since it was last saved (from `work_changes`, most bytes first), and when. `GET /mounts/{id}/unsaved` answers it, cut to the mount as the tree's `unsaved` is: a recipient sees the owner's changes in the shared folder, as a save of theirs would commit them, and a read-only share sees them without ticks. A rename is one entry, `renamed` with its `old_path`, when Git finds it by content (`git diff-tree -M`, 50% alike) and both paths are in the mount; otherwise a delete and an add.
- **A file's diff.** A click on a file shows its lines against the branch for text (`.md`, `.txt`, `.canvas` and other text files that are UTF-8), three lines of context around each change; both versions of an image; the two sizes of anything else. The plugin diffs: it reads both blobs through the mount, and the blob check also accepts the branch's version of a file unsaved in the mount.
- **Save a choice of files.** Ticked files, and **Save ticked**, go to `POST /mounts/{id}/save` as `paths`; the rest stay unsaved, until a later save or the nightly one. Author and co-authors come from the saved paths. A rename is saved whole: a save or a revert of either of its paths takes the other too, so a commit never keeps a copy at the old path, or deletes it before the new one is saved.
- **Revert.** **Revert ticked…** puts the ticked files back as they are on the branch, in the working copy, so every device takes the branch's version at its next sync: an added file goes, a changed or deleted one comes back. Whoever may save a file may revert it: owners anywhere in the repo, `rw` recipients in their shared folder. A confirmation names whose changes go, and says it can't be undone: nothing keeps the reverted versions, and the backup ref on the host is replaced at its next push. The paths leave `work_changes`. An open live note takes the branch's text as it takes any change to the working copy, and keeps edits typed after the revert. A revert counts as a commit request in the rate limit. **Revert all unsaved changes…** is the same for every unsaved file of the vault, in each mount the user may change, after one confirmation: for a mistake that spread before anyone saw it, such as a folder emptied on a phone. **Show unsaved changes** has **Tick all** for the same in the dialog.

- **A message.** Below the files, a field for the commit message; empty, the service makes one up as for any save. `POST /mounts/{id}/save` takes it as `message`, and co-authors still go below it. **Save** asks for one too with the setting **Ask for a message on Save**, off by default, so that Mod-S stays one keystroke.

**Not part of it:** a view in a side pane, a page on the service, and the Git host's compare view on a pushed branch.

### Events

Ruled on 2026-12-08 and built: devices sync when something changed, not on a timer. A device holds its own changes back until a pause, 2 seconds, and sends them as one changes request; that moves the repo's working copy, and the service tells every device that needs to know. Events carry no content, only which mounts moved and their new head; the device syncs as always.

- **The socket.** `GET /events`, a WebSocket on the service's own port, next to `/live`. The first message is `{"token": "<session token>"}`, never the URL; the service answers `{"event": "ready"}`. A socket that has not authenticated within 10 seconds is closed with `4401`, a message is at most 4 KiB, and a user has at most 20 event sockets. One client address has at most 100 WebSockets open at once, `/events` and `/live` together, logged in or not (`VAULT_COLAB_TRUST_PROXY` counts, as for the login limit); past that, an upgrade is answered `429`. The service pings every 30 seconds and closes a socket that stopped answering. Ending a session or disabling an account closes its sockets with `4403`.
- **Who hears what.** Whenever a working copy moves (a device's changes, a save, a live note, a branch that moved), the service sends `{"event": "changed", "mounts": [{"id", "head"}]}` to every socket of a user with a mount that reaches a changed path: an owner's root mount for any change, a recipient's share mount only for a change in the shared folder. A save, which changes no file, reaches only the owners. The access rules are the mount's: a revoked share or a removed owner hears nothing more.
- **Live notes** are held back: their writes tell devices at most every 30 seconds per repo, since the note's editors see them live already; any other change in the repo sends the held one at once. A live write that creates a file, a note new to the repo, goes out at once: the other devices lack the file, not just its latest text.
- **On the device.** The plugin keeps the socket open while it is logged in, and connects again after 2, 5, 15, 30 and then every 60 seconds; when the app or the network comes back it reconnects at once. An event for a mount whose head this device already has, its own changes coming back, starts nothing; any other starts a sync a second later, so a burst of events makes one sync. While the socket is up, the 30-second check pauses, and when it comes up again, one check catches up with what it missed. The 5-minute sync stays, for `.obsidian/`.

**Decisions** (ruled on 2026-12-08)

- The working copy lives on the service, not on the devices. Devices need no Git, recipients never get the repo, and every device sees the others' changes at once.
- Save covers the saving vault's mounts: the whole repo for an owner, the shared folder for a recipient.
- Changes nobody saved are saved automatically every night; since 2026-12-09, or after a quiet time, or never, as each repo's owners set it.

## Live co-editing

Built, checked in Obsidian 1.15.1 on macOS, and used on iOS, Android and desktop at once, three devices in one note, with plugin 0.7.0 (2026-12-12). The decisions are at the end of this section. Live co-editing lets several people type in one note at once and see each other's cursors, on top of the sync above, without changing what is stored where. Git stays the source of truth: the live state of a note is a cache that the service commits like any other change.

**Pieces.** The note's text lives in a [Yjs](https://yjs.dev) document, a CRDT that merges concurrent edits without a server-side decision. The plugin binds it to Obsidian's editor (CodeMirror 6) with `y-codemirror.next`, and draws the other people's cursors from Yjs *awareness* itself: `y-codemirror.next`'s caret holds the person's name as text in the editor, and a phone's keyboard that rewrote the word at the cursor took that name into the note. The plugin's caret is an empty element whose name and dot are CSS generated content, and the colours other devices send are taken only as hex. The service runs a [Hocuspocus](https://tiptap.dev/docs/hocuspocus) server for the documents at `/live`, a WebSocket on the service's own port, so Caddy needs nothing beyond proxying WebSockets. Hono's node-server answers HTTP, and the service takes the server's `upgrade` events itself: `/live` goes to Hocuspocus through `crossws`'s Node adapter, the same one Hocuspocus's own server uses, `/events` to the events (Working copy and Save), and any other path gets `404`. (`@hono/node-ws` wants node-server 1.x, and Hocuspocus's own server would need a port of its own.) A WebSocket message is at most 4 MiB, and a socket that has not authenticated within 10 seconds is closed.

**Which notes.** Markdown files (`.md`) in any mount, opened in an editor while the device is online and logged in. Other files, and notes that are closed, sync only through **Sync now**, as before. `.canvas` and other JSON would need a structured document instead of text, and come later if at all.

**One document per file in the repo, not per mount.** When the owner edits `Projects/Trip/Packing.md` through their root mount and a recipient edits `Packing.md` through a share mount, both must reach the same document. The plugin asks for it with `POST /mounts/{id}/live {path}`, which runs the usual access rules and path check and answers an opaque document id. That id is an HMAC of repo id and repo path under a key derived from the master key, so it is the same for everyone with access, and tells a recipient nothing about the repo or the path.

**Access over the WebSocket**, the Access rules applied per connection:

1. The plugin authenticates each connection with its session token, in Hocuspocus's first message, never in the URL.
2. Each document a connection opens is checked against the ids that `POST /mounts/{id}/live` issued to that user, and the access rules of the mount it was issued through run again; anything else is refused. A refused document reports `unauthenticated` or `forbidden` to the client.
3. A read-only share opens the document as a read-only connection, whose updates the service drops; the plugin makes the editor not editable as well.
4. Stopping a share, making it read-only, removing an owner, disabling an account and ending a session act on open connections at once: they are closed, or turned read-only. After every API request that changes something, except commits and live ids, the service runs steps 1 to 3 again for each open connection: one that fails gets a stateless `{"event": "revoked"}` and is closed, and one whose share changed mode gets `{"event": "mode", "mode": "ro"}` (or `"rw"`) and turns read-only, or editable again.
5. Limits: 50 documents per WebSocket and 20 WebSockets per user, past which a document is refused as `too_many_documents` or `too_many_connections`; 3000 messages per WebSocket and minute, typing and cursors together, as a token bucket, past which the document's connection closes as `rate_limited` and the plugin reconnects; and 2 Mi characters for one note: a longer note is not live (`too_large`), and a document that grows past it takes no more edits. Before authentication, a message is at most 4 MiB, and Hocuspocus's own limits on unauthenticated queues apply.

**Loading and committing.**

- **Load:** a document that no one has open is built from the file's blob at the branch head. The service notes that blob's sha as the document's *base*.
- **Write:** 2 seconds after the last edit, at most every 10 seconds while typing goes on, when the last editor leaves, and for every open document when the service stops, the service writes the document's text into the working copy (Working copy and Save), with the base as the expected sha (Hocuspocus's debounced store). The bytes each person typed, counted in bytes of their updates, go into `work_changes`, so the save that commits the note names whoever typed most as author and the others as co-authors. A text equal to its base writes nothing. A write that fails for another reason is tried again after 30 seconds while the document stays in memory.
- **Git moved meanwhile** (a **Sync now** from a device that is not live, or a push from another Git client): the commit answers a conflict. The service merges base, document and new blob line by line, and applies the difference to the document as an edit of its own, line by line, so unchanged text and the cursors in it stay put. Where both changed the same lines, both versions stay, the live one first: nothing anyone typed is dropped. Then it writes again, up to five times in a row. Editors see that change appear live. A file deleted in Git meanwhile is created again with the document's text, since an edit wins over a delete, as in Sync now. The same happens without a conflict whenever the working copy moves, by a device's change, a save or a branch that moved, and the file's blob differs from an open document's base. Repos with open documents are checked every 15 seconds and fetched at most once per fetch interval, so a push from another Git client shows up too.
- **Renamed or deleted in Git:** the service sends the document's editors a stateless `{"event": "gone"}` and closes the document; the plugin tells its user. A document with live edits not committed yet stays open instead, and its next commit creates the file again: an edit wins over a delete.
- **Crash safety:** until a document is committed, its Yjs state is kept in SQLite (`live_state`, `live_updates`): a snapshot when it is loaded and after each commit, and every update since as it arrives, the service's own from Git included, so a crash loses nothing that reached the service. Hocuspocus's Database extension would only store at the same debounced moment as the commit, and its SQLite extension needs the native `better-sqlite3`, so the service writes the rows itself with `node:sqlite`. At startup, before `/live` takes connections, and before a document is loaded again, kept state is rebuilt from the snapshot and the updates: committed as it is when its base is still the file's blob at the head, with the authors counted from the updates; otherwise its text goes into a conflict copy next to the file, `<name> (conflict <date> <user>).md`. A recovery that fails, for example while the host is unreachable, is tried again every 15 seconds, and the document can't be opened until it succeeds.

**On the device.**

- **Binding:** the plugin adds one editor extension, a CodeMirror compartment in every editor that is empty until the note it shows is live, and then holds `yCollab` for it. Obsidian reuses an editor when another file opens in its tab, so the binding follows the file the editor shows. A note goes live when it is a Markdown note in one of the vault's mounts, the user is logged in, **Live editing** is on in the settings (the default), and the service grants it. All notes share one WebSocket, and several editors of one note share its document.
- **A fresh document per connection:** a dropped connection ends every live note, and binding again starts from a new Yjs document. The service builds a document from Git again after a restart, or once everyone left it, with new Yjs item ids; an old document synced into that would put the note's text in twice. An editor tries again after 2, 5, 15, 30 and then every 60 seconds while the service is out of reach. The editor must show exactly the live text before it binds; a note that differs has its offline edits brought in first (below).
- **Offline edits:** a note edited while the device was offline, or while its connection was down, differs from the live document. Before binding, the plugin merges three ways: the base is the last text the device had in common with the document (kept in memory across a dropped connection, and stored per file when a note leaves live), or else the file's text at the last Sync now, which clears the stored ones; the device's text is one side and the document's the other. The difference between the document's text and the merged one goes into the document as edits of this device's own, line by line, and the editor is brought to the merged text. Where both changed the same lines, every line of both stays, and a line both have appears once, so a device that saw some live edits before it went offline doesn't bring them in again. It never replaces the document with the file, or the file with the document. A read-only share's changed note stays out of live, and Sync now keeps its text as a conflict copy.
- **Sync now and live notes:** while a note is live, the service commits it. **Sync now** leaves such paths alone, file and base, and renames that touch them, as long as the note is in the working copy or has a base on this device. A live note new on this device and missing from the working copy goes out like any new file: the live document writes only text that differs from the working copy's, so an empty new note would otherwise reach nobody until it is closed. Once the note has left live, the file holds the service's text, so the next sync finds it equal to Git and records the base without a commit. That way a note edited live never ends in a conflict copy of itself, and is never committed twice. A note renamed or deleted right after typing in it live leaves its old path in the working copy with the text the live document wrote there, which no sync on this device had seen. The plugin recorded that text when the note left live (Offline edits), so the next sync knows the file at the old path is this device's own and not someone else's later edit, and deletes it there instead of pulling it back; a different text there, someone else's, still wins over the delete. A rename changes the path of the file an editor shows without any editor update, so the plugin tells the editor bindings of every rename, and a renamed note leaves live under its old name at once.
- **Undo:** in a live note it undoes only one's own edits, not other people's, which Obsidian's built-in history would do. Mod-Z and Mod-Shift-Z go to Yjs's `UndoManager` before Obsidian's history sees them, and changes from others stay out of that history, so Obsidian's own **Undo** command, as on a phone's toolbar, also takes back only one's own edits.
- **Presence and read-only shares:** the status bar shows a live note as `● Live with alice, bob`, and `read only` for a read-only share, whose editor takes no input. Obsidian mobile has no status bar, so there the note's header gets a people icon with the same text, shown as a notice when tapped. Others' cursors and selections carry their username, in one colour per person, from Yjs awareness.
- **Reconnecting:** after sleep, a lost network or a phone app in the background, the plugin reconnects and catches up; edits made in between merge as above. When the app comes back after more than 30 seconds in the background, or the network comes back, the plugin drops its WebSocket, which may be dead without knowing it, and every editor binds again at once to a fresh document instead of waiting for its next retry.

**What a recipient can and can't see** gains one row: the usernames and cursors of the others in the same note, while they are in it. Nothing about presence is stored.

**Decisions** (ruled on 2026-11-21)

- **Hocuspocus** serves the documents, not plain `y-websocket` with our own server code.
- **Commits after a pause:** 10 seconds after the last edit, at most every 60 seconds while typing goes on, and when the last editor leaves.
- **One commit per pause**, authored by whoever typed most since the last commit, with the others as `Co-authored-by:` trailers.
- **Presence:** cursors and selections with usernames, one colour per person, and who is in the note shown in its status.
- **Every Markdown note in any mount** is live while open, the root mount included, so one person's laptop and phone edit live too.
- **Desktop and mobile together:** live editing ships when it works on iOS and Android as well, which it does since 2026-12-12.

## Federation between services (proposal)

Proposed and its open questions ruled on 2026-12-08 (Decisions, below); built as [docs/federation-plan.md](federation-plan.md) describes, and released with plugin 0.3.1. Today everyone in a share has an account on the same service. Federation lets each person run their own service and still share folders across them: Marcel's repo is connected to his service, Jenny's to hers, and either of them can share a folder with the other.

**The model: identity at home, content at the owner's service.** Each service stays the only one that touches its repos, checks access to them and holds their credentials. A user's home service vouches for who they are; the service that owns a repo decides what they may reach in it. Jenny logs in at her own service only, and never anywhere else. For a folder Marcel shares with her, her devices get a session on Marcel's service through hers, without her seeing it, and sync, edit live and hear events there directly. Neither service ever holds the other's credentials, and Jenny still never learns where Marcel's repo is hosted.

**Example.**

1. Marcel and Jenny, as the admins of their services, peer them.
2. Marcel shares `Projects/Trip` with `jenny@jennys-server`, a user his share dialog found in the directory of Jenny's service.
3. Jenny's service lists the offer, and she mounts it as `Trip` in one of her vaults.
4. Her devices get a session on Marcel's service and sync the folder there. Her edits go into the working copy of Marcel's repo, and a save commits them with Jenny's author name and email, as for any recipient.

**Pieces.**

- **Service names.** Each service has a name its admin sets, `VAULT_COLAB_SERVER_NAME`: lower-case letters, digits, dots and dashes, such as `jennys-server` or `notes.example.org`. It is not a domain and needs none, so two containers, or a server and a laptop on one LAN, can peer. A remote user's address is `username@server-name`; users of one's own service go by their username alone.
- **Peering.** An admin creates a peer invite on one service: its URL, its name, its public key and a single-use code. The other admin redeems it, the two services exchange names and Ed25519 public keys, and each keeps a `peers` row: URL, name, public key, state. A peering whose name equals the service's own or an existing peer's is refused, saying which name clashes, so one admin renames their service first; a service's name is fixed while it has peers, since addresses carry it. Either side can end a peering. The URL can be plain HTTP, for a LAN or a test: requests are signed either way, but content and session tokens then cross that network unencrypted, which the invite page says.
- **Server-to-server requests** at `/federation/v1/…`, signed with the sending service's Ed25519 key over the receiver's name, method, path, a timestamp and the body's hash, and checked against the key stored for that peer; a request more than five minutes old is refused. The receiver's name keeps a hostile peer from passing a request it got on to a third service as the sender's, such as one that ends a peering (2026-12-12; services from before and after this change refuse each other's requests). An answer from a peer is read up to 4 MiB. A peer acts only for its own users: a request it makes for `jenny` is mapped to the remote user `jenny@jennys-server` and to nobody else.
- **Directory.** Each service answers `GET /federation/v1/users` to its peers with the username, author name and author email of every active user, as Nextcloud's federation does; the share dialog suggests `name@server-name` from it. A service keeps the remote users it shares with in `remote_users` (peer, username, author name and email, refreshed from the directory), for commit authors, the share list and the admin page.
- **Shares to remote users.** A share's recipient is a local or a remote user. Offering one sends it to the recipient's service (`POST /federation/v1/offers`), which lists it among her offered shares as a local offer would be. Mounting it stores a mount of kind `remote` in her vault on her service: the peer, the owning service's share id and the folder name. Her service tells the owning one, and the share becomes `active`. Stopping, leaving and making read-only travel the same way, and act on open connections at once, as today.
- **Sessions for remote users.** The plugin asks its home service for an assertion for a peer (`POST /peers/{id}/assertion`): a token of a minute's validity, signed by the home service, naming the user and that peer. It presents it to the owning service (`POST /federation/v1/session`), which checks signature, audience and expiry and answers a session limited to that remote user's share mounts. Such sessions show in the owner's admin page, and end with the share, with the peering, or when the home service says the account was disabled.
- **The plugin** keeps a session per service. `GET /me` at home lists a remote mount with the owning service's URL and the mount's id there; that mount's sync, live notes and events go to that service, with one live WebSocket and one events socket per service. The plugin asks for a fresh assertion whenever its session there is missing or ended, so the user never logs in there. Cursors show `jenny@jennys-server`.
- **What stays the same.** On the owning service a remote user is a recipient like any other, through the same endpoints: access rules, path checks, the working copy, Save, conflict handling, live editing, events. The recipient's own service never sees the shared content.

**Reachability.** The services reach each other, and a recipient's devices reach the owning service, at whatever URL the peering names: a public name, a LAN address, or one network between households such as a WireGuard or Tailscale mesh. That is a matter of each deployment, not of the design. Tests and development use two services in one process, two containers, or two machines, such as two servers, or a server and a laptop.

**Trust.**

- A peer vouches for its own users. A compromised or hostile peer can act as any of them, and so reach every folder shared with them, and nothing more: no other folder, no repo URL, no credential.
- The directory hands usernames and author identities to every peer. Author emails default to noreply addresses, so a real address goes out only where a user set one.
- Ending a peering revokes every share with its users and ends their sessions at once.

**The alternative: the home service relays.** Jenny's devices would talk to her service only, which would forward every mount request, the live documents and the events to Marcel's service for her. Devices would need to reach their own service only, but her service would see and pass on all shared content, relaying Yjs documents and events between two Hocuspocus servers is a good deal more code, and every request gains a hop. The user sees no difference, since she logs in at home either way, so a relay can still follow should devices often fail to reach an owning service.

**Effort.** More than live co-editing was: service names, peering and signed requests, the directory and remote users, shares and mounts across services, remote sessions, the plugin with several services, and tests with two services in one process plus a dev setup with two.

**Decisions** (ruled on 2026-12-08)

- A user logs in at her own service only. What her devices do underneath does not matter to her, so they get sessions at the owning service, and no service relays another's content.
- Every user of a service is listed to its peers, as in Nextcloud's federation.
- A service is known by a name its admin sets, not by a domain, so peering works on a LAN and in tests; a clashing name is refused at peering.
- How services and devices reach each other is up to each deployment.

## Git LFS per repo (proposal)

Ruled on 2026-12-11; not built yet. A repo whose vault holds big pictures, PDFs, audio or video can keep them in Git LFS, so the repo itself stays small and its host's file limits (GitHub's 100 MB) don't bite. Other repos keep plain Git.

**One setting.** An owner turns on **Use Git LFS** for a repo in **Manage this vault's repo**, and picks which file types go to LFS. Everything else happens on the service: `.gitattributes`, pointers, and uploading and downloading objects. Devices see no difference: they send and get a file's content, under the sha that content has as a plain blob, so the plugin's sync protocol doesn't change, and neither do shares, federation or live editing.

**File types.** A list of extensions, filled in with these when LFS is turned on: `png jpg jpeg gif webp heic pdf mp3 m4a wav ogg flac mp4 mov webm mkv zip`. The owner unticks or adds types. `md`, `canvas` and `base` are refused, since the service merges them and edits notes live. The types are by name and not by size because every Git client applies `.gitattributes`, and `.gitattributes` matches paths.

**Where the setting lives.** In the repo, not the database: the types are the lines `*.<ext> filter=lfs diff=lfs merge=lfs -text` of the repo's root `.gitattributes`, which `git lfs` on anyone's computer reads too. The service writes only those lines and keeps every other line as it is. LFS lines that someone else wrote, such as a folder pattern, are followed and shown, but not edited. Whether a path goes to LFS is `git check-attr --source=<commit> filter`, against the working copy. LFS is on for a repo when that `.gitattributes` has an LFS line or the working copy holds an LFS pointer.

**Turning it on** is always allowed:

1. The service checks that the host speaks LFS, with a batch request for an object that doesn't exist. A host without LFS, such as a Gitea with LFS switched off, or a credential that may not use it, leaves the setting off with the host's answer (`502 lfs_unsupported`).
2. It changes the working copy, as one unsaved change by the owner: `.gitattributes` gets the lines, and each file of those types in the working copy is replaced by its pointer, after the service has uploaded its object. **Show unsaved changes** lists these files as moved to LFS, with no diff.
3. The next save takes all of it to the branch, as with any other change.

History is not rewritten: the files stay in the commits that already hold them, so the repo doesn't shrink, but no new version of them lands in plain Git.

**Changing the types.** A type that is added moves its files into LFS, as in step 2. A type that is removed moves its files back into plain Git. Every LFS file the service wrote is within the maximum file size, but one pushed by another Git client may not be. While a file of the type is over that size, removing the type is refused (`409 lfs_too_large`), naming the file.

**Turning it off** is allowed only when the working copy holds no LFS pointer. Otherwise it answers `409 lfs_in_use` with the number of files, and the switch shows why it can't be turned off. The way out is to remove the types, which moves the files back, or to delete the files. Turning it off removes the LFS lines from `.gitattributes`. A repo connected with LFS lines or pointers already in it is on from its first verify, with its types read from `.gitattributes`.

**What the service does.**

- **Objects** live in the clone, at `clones/<repo id>.git/lfs/objects/<aa>/<bb>/<oid>`, the layout `git lfs` itself uses. The service downloads the objects that the branch head and the working copy name, after each fetch, and never those that only history names. Nothing is pruned yet.
- **Pointers stay on the service.** A table `lfs_blobs` maps each pointer blob's sha to the sha, size and LFS oid of its content. Every tree, diff and blob answer gives a pointer entry as its content: the content's sha and size, and the object's bytes for a blob read. The expected shas of a device's changes are checked in the same terms. A device's change to an LFS path is hashed, stored as an object, and enters the tree as its pointer. Schema version 16 adds the table.
- **Never a pointer without its object.** Before each push, of the branch at a save and of the working copy's backup ref, the service uploads every object that the pushed commit's new pointers name. If an upload fails, nothing is pushed, and the save fails with the host's message. An object that another Git client never uploaded can't be fetched: devices don't get that file, and the repo's state detail names it.
- **The service speaks the LFS batch API itself**, with `fetch` and the basic transfer, not through the `git-lfs` binary. Three reasons: the token goes only to the repo's host, never to the storage host a batch answer may point at, which `http.extraHeader` would send it to; every URL in a batch answer passes the private-address check, with no redirects; and objects stream to and from disk. Over HTTPS the endpoint is the repo URL with `.git/info/lfs` appended (or just `/info/lfs` if the URL already ends in `.git`), with the repo's token. Over SSH, `ssh <host> git-lfs-authenticate <path> upload|download` with the deploy key answers the endpoint and its header. GitHub, GitLab, Gitea and Forgejo serve both ways. A `.lfsconfig` that names another LFS server is not supported, and turning LFS on with one is refused.
- **Size.** The clone's size, and its size alert, count the LFS objects too. The host's LFS storage and bandwidth quotas are the owner's concern, and the service downloads each object only once.

**The maximum file size stays.** `VAULT_COLAB_MAX_FILE_MB` still applies to LFS files. Since 2026-12-11 the service's memory no longer grows with a file's size ([Large files](#large-files)), so a larger maximum for LFS repos is a question of the devices, which hold a file whole while they send it, and of the host's LFS limits.

**API.** `PATCH /repos/{id}` takes `lfs_types`: a list of extensions, or `null` to turn LFS off. `RepoInfo` gains `lfs`: `null` when off, else the types, the other LFS patterns, and how many files are in LFS and their size. The admin page's repo list shows the same.

**Testing.** Gitea in the tests, with its LFS server on. Git's own smart HTTP server has no LFS, so the HTTPS tests add a small LFS server of their own. GitHub on a throwaway repo, with a deploy key and with a fine-grained token, before a release.

## Development and testing

The proof of concept is tested at three levels, all on one machine and without a Git host:

- **Unit and API tests** (`npm test`) run the service in-process against bare repos in a temporary folder. The plugin's sync engine runs against that same service, with the vault's files in memory or on disk, so it is tested end to end except for the Obsidian shell itself.
- **Two encoders:** the plugin encodes file content as base64 and hashes as hex with `Uint8Array`'s own `toBase64()` and `toHex()`, which Obsidian 1.15's Chrome, Safari and Android WebView have, and falls back to hand-written code without them. `npm test` runs the plugin's and shared tests twice: with the methods removed, and with them present. Node 24 has them only behind `--js-base-64`, whose unfinished V8 version encodes a subarray from the start of its buffer and gets hex digits wrong, so that run puts stand-ins built on `Buffer` in their place. In Obsidian 1.15.1 on macOS (Chrome 150) the native methods give the same output as the fallback, subarrays included, and encode 25 MiB in 3 ms instead of 320 ms. Syncing and uploading a file over 15 MiB work in Safari's and Android's WebView too, tried on devices with plugin 0.7.0 (2026-12-12).
- **The container** (`npm run docker:smoke`) builds the image and runs one commit through `git` inside it.
- **Obsidian** (`npm run dev:server`, `npm run dev:setup`, the walkthrough in the README) runs the service from source with its data under `dev/`, and prepares two vaults, Alice and Bob, with the plugin installed.

**Walkthrough results.** On 2026-11-21 all thirteen steps passed in Obsidian 1.15.1 on macOS, and so did the manual setup's flows (account from an invite, connecting a local repo) and a repo move with a different history. Obsidian was driven through its developer tools, with a profile of its own and native menus turned off in the test vaults so that the folder menu can be read. The run also confirmed the adapter's behaviour that the file layer relies on: `adapter.list('/')` gives vault paths with dot-folders included; `stat().mtime` stays the same for a file nobody touched, so a second **Sync now** without edits pushes and pulls nothing; and a note open in an editor shows a pulled change at once. Obsidian reports the renames of a folder's files before the folder's own, which the plugin's rename bookkeeping allows for.

**Local repos.** A test needs Git hosts nobody has to set up, so the service can take a local bare repo as a remote: `POST /repos` with `auth_kind` `none` and a path on the service's host as `url`, with no credential. It is accepted only when the service runs with `VAULT_COLAB_ALLOW_LOCAL_REMOTES=1`, which `npm run dev:server` and the tests set. It must never be set in production: it would let any user read any path on the host as a repo. The plugin offers it in **Connect this vault's repo** as *Local path, no credential (test setups only)*.

**Where shares are managed** (2026-12-12). The plugin's settings list them: **Shared by you**, one row per folder and person, with their access and **Stop sharing**; and **Shared with you**, with the folder each has in this vault, **Add to this vault** where it has none, and **Leave**. The command **Manage shares** opens the settings there. A folder's own menu follows how it is shared (`folderSharing` in `shares.ts`): **Share folder…**; for one the user shares, **Manage sharing…**, the same dialog with everyone who has it above the field for one more person, and **Stop sharing…** for all of them; for one shared with the user, **Leave folder shared by …**. Stopping and leaving ask first. The dialog suggests this service's users (`GET /users`) and its peers' (`GET /peers/users`), opens without waiting for either, and says at the field why a share was refused. In the file explorer, a folder the user shares and one shared with them each carry an icon. Obsidian has no API for the explorer's rows, so `folder-marks.ts` writes style rules that match a row by its `data-path`: should Obsidian rename that attribute or the row's class, the icons disappear and nothing else breaks.

**Code layout of the service.** `app.ts` only composes: the middleware every request passes, in order (access log, caching, body limits, the session, `adminOnly` on `/admin/*`), and the route modules, the public ones before the session and the rest after it. `routes/` holds one module per area (accounts, admin accounts, admin service, admin vaults, peers, vaults, repos, shares, mounts, live), each built from one `Deps` object (`http/context.ts`) and turning a request into a call and an answer; `http/schemas.ts` holds the request bodies. `domain/` holds the rules: the access rules and what a mount holds (`mounts.ts`), applying a device's changes (`changes.ts`), vaults and their repo (`vaults.ts`), accounts, their invites, logins and setup links (`accounts.ts`), offering, changing, adding and ending shares, a peer's included (`shares.ts`), ownership, repo credentials, and live documents. An action in `accounts.ts` and `shares.ts` is one function that writes its one entry to the audit log, and a refused one writes none (`test/audit.test.ts`). `store/` holds every query, one module per table (`users.ts`, `sessions.ts`, `vaults.ts`, `mounts.ts`, `shares.ts`, `repos.ts` and so on, the live tables in `live.ts`, the audit log in `audit.ts`), and every row type in `rows.ts`; nothing outside it writes SQL but `db.ts`'s migrations, so a query such as a user by id is written once. A store function runs one statement, or a few that belong together such as deleting a user and everything that names them. `repos.ts`'s `RepoManager` owns the clones and their lock; the working copies' backups on the host are `work-backups.ts`, which reaches a clone only through the manager's lock, and the saves a repo makes by itself are `autosave.ts`, which `main.ts` runs every minute. `uploads.ts` takes a device's raw uploads to disk and into a clone, and remembers for an hour who uploaded what. `admin/` is the admin page, in TypeScript with Preact (ruled on 2026-12-11): `index.html`, an empty shell, `admin.css`, and `main.tsx`, which draws `app.tsx` into the body. `app.tsx` logs in and out, loads the service's answers the pages draw from, again after every action, and holds the sidebar; `pages/` holds one component per page (status, activity, accounts, invites, sessions, vaults, repos, shares, peers, password), `ui.tsx` the setting rows, groups, forms, dropdowns, toggles, panels and the button that asks before it acts, `setup.tsx` the setup link with its QR code and the welcome sheet, and `api.ts` the requests. The page imports `@vault-colab/shared` (`parseSetupLink`, the answers' types, which the routes that send them check too), types each request body from the service's own schema in `http/schemas.ts`, and draws its icons with `lucide-preact`, each from its own module through `icons.ts`: the package's index exports all of its 2000 icons, which esbuild would parse at every start, at 200 MiB of the container's 256. `admin-page.ts` bundles it with esbuild into one script when the service starts, in some 10 ms, so there is no build step; a page that does not compile stops the service at startup, and the service serves the shell, the style and the script, never the sources. Then it stops esbuild, whose `buildSync` would otherwise keep a worker thread and esbuild's own process, over 100 MiB, for as long as the service runs. `npm run typecheck` checks the folder with its own `tsconfig.json`, and `test/admin-page.test.ts` runs the bundle in jsdom against a service: logging in, every page, an account and its setup link, a session ended, a repo and a vault, an invite. `git/`, `federation/` and the live and event servers are as before. A test walks every route under `/admin` and on `/invites` and expects a non-admin to be refused. The service's tests start their services from one fixture, `test/service.ts`: a service of its own for a `describe` block (`useService`) or a test (`startService`), its people registered and logged in, in this process or, with `serve`, on a port with live editing and events as `main.ts` runs them; the federation tests start two such services and peer them. A block sets up the vaults and shares it needs itself, so it runs alone and depends on no other block's state.

**Code layout of the plugin.** `main.ts` registers and wires only: it loads the settings (`settings.ts`), builds the parts in `obsidian/` in the order they need each other, and registers the commands, the vault and workspace events, the editor extension, the setup link handler and the settings tab. `obsidian/core.ts` is what every part shares: the settings, the home client and the mounts' services, `/me` and the vault it names, and the session, whose end the parts that used it hear of. The parts are `account.ts`, `repo.ts` and `sharing.ts` for the commands of each area, `syncing.ts` for a sync of the vault and what it reports, `saving.ts` for Save, the list of unsaved files and Revert all, `status-bar.ts` with the pause of automatic sync, `live.ts`, `events.ts`, `folder-marks.ts` and `settings-tab.ts`; each takes the core and only the other parts it calls. `obsidian/modals/` holds one file per dialog. Text and decisions without Obsidian in them are functions with tests: the sync report and the paused and push texts (`sync/report.ts`), the status line (`status.ts`), the size and history alerts (`alerts.ts`), the revert confirmation (`review.ts`), how a folder is shared, what a rename means for it and whom the share dialog suggests (`shares.ts`), the file explorer's marks (`folder-marks.ts`), the managed repo and its automatic saves (`repos.ts`), and the live cursor colours (`live/user.ts`). The engines in `sync/` and `live/`, the client and the services are as before.

**Dialogs on every screen.** The dialogs and the settings tab are rows of Obsidian's `Setting`, and `styles.css` holds what those need beyond Obsidian's own rules, scoped to the class `vault-colab` (`SCOPE` in `modals/form.ts`). Rows are the dialog's direct children, never in a box of their own, since Obsidian takes the padding off a box's first and last row; rows that come and go are toggled one by one. A row with a text area, a URL or three controls is `stacked`: its controls go below its text at any width. Headings are `setHeading()`. On a phone, controls share a line where they fit and wrap where they don't; German, whose texts are longer, at 320 px is the test.

**Upgrades** (ruled on 2026-12-10). A service, and a plugin, upgrade in place from any lower version, as long as the step crosses at most one major version: 0.2 to 0.3 or to 0.6.2, 1.1 to 2.0, 1.4 to 2.3.1 all work; 1.1 to 3.2 need not. That covers the database migrations and the plugin's own state (`data.json` and its state folder): a migration may be dropped once it is two majors old. Plugin and service ship together, and in 0.x nothing keeps an older plugin working with a newer service or the reverse, so the protocol carries no compatibility fields for them.

## Milestones and effort

Milestones 1 to 5 are the proof of concept, about 5 to 6 weekends of work. Conflict handling and the edge-case rules add 1 to 2 more. The estimates assume someone comfortable with TypeScript and Obsidian's plugin API.

1. **Git spike** (1 evening): a script that builds a commit on a bare clone through a temporary index, with separate author and committer. It pushes with a deploy key and recovers from a rejected push. Run it against a throwaway local Gitea container and one other host.
2. **Accounts** (1 weekend): invites, registration, login, sessions, and the admin page.
3. **Repos, vaults and root mounts** (1 to 2 weekends): connecting a repo, co-owners, key generation, encrypted credentials, the probe push, vaults, the clone cache with its per-repo lock, and `tree`, `blob` and `commit` with path checks.
4. **Plugin sync, root mount** (1 to 2 weekends): login, choosing the vault, adapter scan with a hash cache (`.obsidian/` included), the classification table, pull, push, retry, base storage, **Sync now**, and the status bar.
5. **Shares** (1 weekend): the share endpoints, **Share folder…** in the file menu, mounting into a chosen vault, and excluding mounts from the root sync.
6. **Conflicts and edge cases** (1 to 2 weekends): diff3 merge, conflict copies, workspace files, renames, revoke cleanup, letter case and Unicode, lost push access, and the size alert.
7. **Deployment:** the `vault_colab` role, the Caddy site, the DNS record and backup paths.

Once milestone 5 is done, two people with repos on different hosts can test one shared folder.

## Open questions

- [x] Git LFS, opt in per repo: the service keeps the objects in its clones and speaks the batch API itself, against GitHub, GitLab, Gitea and Forgejo (ruled on 2026-12-11, [Git LFS per repo](#git-lfs-per-repo-proposal)).
