# Obsidian Vault Colab: vault sharing on any Git host

Date of the initial version: 2026-11-21.

## Summary

Obsidian Vault Colab keeps Obsidian vaults in Git repos. The owners select the host, for example Gitea, GitLab, GitHub or an SSH server. Users can share single folders with each other. The service must only have push access to each repo. One of the owners of the repo gives this access.

A recipient mounts a shared folder as a top-level folder in one of their vaults. They can read, edit, create and delete files in it. The service pushes their changes with the credential of the repo, with the recipient as the author. Only people with access to the repo on its host see that history.

The system has three parts:

- the Vault Colab service, where a user must have an invite to get an account
- the Vault Colab plugin, which syncs automatically and has a **Save** command
- the Git hosts that the users already have

The ID of the plugin is `vault-colab`. The rules for Obsidian community plugins do not permit "obsidian" in a plugin ID.

**Goals**

- All the files in a vault sync, also `.obsidian/` with its settings, themes and plugins.
- A user can have more than one vault, and a repo can have more than one owner.
- The root of a vault is in a Git repo, on a host that uses Git through SSH or HTTPS. The service must only have push access to it.
- An owner can share a folder at all depths. The recipient mounts it at the top level of one of their vaults, with a name that they select.
- The edits of a recipient are committed with the recipient as the author, and pushed with the credential of the repo.
- Recipients never get access to the owner's repo, its address or its history.
- The system operates on desktop and mobile without Git on the device.
- Devices sync automatically, and a commit occurs when a user saves ([Working copy and Save](#working-copy-and-save)).
- Owners get a warning when the size of a repo passes a limit.

**Non-goals**

- Access to the history for recipients.
- A share of a shared folder, a share in a share, or a share of one file.
- A sync while Obsidian is closed.
- A login through an external identity provider, for example OIDC (dropped on 2026-12-09).
- Signed commits.
- Functions for one host: no host APIs, webhooks or pull requests. Git LFS is the only exception. Owners can select it for each repo ([Git LFS per repo](#git-lfs-per-repo-proposal), not built).
- End-to-end encryption, at this time. The person who runs the service can read all the connected vaults. There is a plan for repos that hide the notes from this person ([encryption-plan.md](encryption-plan.md), not built).

## Concepts

All that the plugin syncs is a **mount**: a folder in one Git repo, at a location in a local vault. The root mount of a vault connects the root of a repo to the root of the vault. A share that the user accepted connects a different user's folder to a top-level folder of the vault.

| Term | Meaning |
| --- | --- |
| User | An account on the service. A user makes it with an invite, or the admin makes it with a setup link. It has a username, a password (none for an account that the admin made), and the author name and email for commits. |
| Vault | A sync target of a user, with a name. There is one for each Obsidian vault. It can have a root repo, and it can have many share mounts. A user can have more than one vault. |
| Repo | A Git repo that is connected to the service: clone URL, branch, credential. A repo can have more than one owner. Each owner can use it as the root of one of their vaults. |
| Repo owner | A user with full rights on a repo. They can use it as a vault root, share its folders, manage its credential and add other owners. |
| Repo credential | An SSH deploy key that the service makes (recommended), or an HTTPS token. It belongs to the repo. The service uses it for all commits to the repo, for changes by all users. |
| Share | An offer of one folder in a repo from one of its owners to one recipient, with the mode `rw` or `ro`. |
| Mount | A repo folder in a vault. A root mount is the root of a repo at the root of the vault. A share mount is a shared folder at a top-level folder, with a name from the recipient. |
| Base | For each mount and file: the blob hash and (for text) the content at the last successful sync. The plugin keeps it on each device. |

**Example.** Marcel's vault Personal has a repo on his Gitea as its root. He shares `Projects/Trip/` with Anna. Anna has two vaults. She accepts the share into her vault Travel, which has a root repo on GitHub, and gives the mount the name `Trip`.

Her `Trip/Packing.md` is then `Projects/Trip/Packing.md` in Marcel's repo. When she syncs an edit, the service pushes a commit to Marcel's repo with the deploy key of that repo. Anna is the author. Marcel sees the commit in his history on Gitea. Anna sees only the current files in `Trip/`, and never gets the location of Marcel's repo.

## Architecture

The plugin never connects to a Git host. It calls the Vault Colab service. The service makes sure that the user has access, uses its own clone of each vault repo, and pushes with the credential of that repo.

```mermaid
flowchart LR
  M["Marcel, owner<br/>Root mount at the vault root<br/>Shares Projects/Trip/"] -->|HTTPS| S
  A["Anna, recipient<br/>Root mount + mount Trip/<br/>Edits Trip/ in place"] -->|HTTPS| S
  S["Vault Colab service<br/>Accounts and shares<br/>Examines each path<br/>Pushes as the owner,<br/>author = user who edits"]
  S -->|as Marcel| RM
  S -->|as Anna| RA
  subgraph HA["Host A, for example Gitea"]
    RM["marcel/vault<br/>Projects/Trip/ shared<br/>History: only Marcel"]
  end
  subgraph HB["Host B, for example GitHub"]
    RA["anna/vault<br/>Only her own notes"]
  end
```

When Anna edits a file in `Trip/`, the commit goes to Marcel's repo. The service pushes it with Marcel's credential, with Anna as the author. Owners see the history on the host of their repo. Recipients never get the location of that host.

- **Git hosts** contain the repos and their history. The service uses only the Git protocol and no host API. Thus Gitea, Forgejo, GitLab, GitHub and an SSH server are all possible.
- **The Vault Colab service** (TypeScript on Node.js) contains accounts, invites, vaults, shares and repo credentials. It keeps a full bare clone of each connected repo, examines each path, and makes each commit with `git`. It shares the hash code and the path code with the plugin.
- **The Vault Colab plugin** (TypeScript) scans the vault through the file-system adapter of Obsidian. Thus the scan includes hidden folders, for example `.obsidian/`. The plugin runs the three-way sync and writes conflict copies. It adds these commands:
  - **Log in** and **Log out**
  - **Save**, **Sync now** and **Show conflicts**
  - **Share folder…** (also in the menu of a folder), **Add a folder shared with you** and **Manage shares**
  - **Connect this vault's repo** and **Manage this vault's repo**
  - **Logged-in devices** and **Create an invite (admin)**

## Accounts, vaults and repos

A user must have an invite to make an account. The service does not depend on one Git host. Each user makes vaults, and connects repos when they give the service push access to them.

**Accounts**

- **Invites:** the admin makes invites for one use. They expire after 7 days. The user of an invite makes the account with a username, a password, an author name and an author email. The deployment makes the first admin, with a password from the secrets of the deployment.
- **Setup links:** the admin can also make the account, in the admin page. The admin enters the username, the author name and email, the admin role, and if necessary a first vault. This account has no password.
  - The admin gets a setup link: `obsidian://vault-colab-setup?service=<service URL>&code=<code>`. The page shows it one time, with its QR code and a welcome sheet to print.
  - The code is 24 random bytes, stored as SHA-256. It is valid for one use and expires after 7 days, the same as an invite.
  - The plugin registers the `vault-colab-setup` link. A user opens the link, or scans the QR code on a phone. The plugin then exchanges the code at `POST /setup` for a session of that device. If the link contains a vault, the device uses that vault and does not ask. If the link does not open Obsidian, the user pastes it in **Log in**, under *I have a setup link*.
  - The link logs the device in for an account with a password and for one without.
  - The QR code comes from the service (`qrcode-generator`), and the page draws it as SVG. The login of the admin page also accepts a setup link.
- **Setup links for more devices** (added on 2026-12-11). Each additional device gets its own setup link. It comes from **Add a device** in the plugin, or from **Manage** of the account in the admin page.
  - **Add a device** is a command, and a button in the Devices row of the settings. It shows the link as a QR code. The user scans it with the camera of a phone or tablet that has Obsidian and the plugin.
  - The link contains the vault that this device syncs. It is valid for 15 minutes, because the second device is near.
  - A new link revokes the user's earlier links that are not used. Thus only the last code is valid. The links from the admin stay valid.
  - **Reset login** in the admin page ends all the sessions of the account, here and at peers. It deletes the password, revokes the open setup links, and shows a new link.
- **Passwords** are stored as Argon2id hashes. An account without a password has an empty hash, which never verifies.
- **Login:** the command **Log in** asks for the service URL, the username and the password. It calls `POST /login` with a device name.
  - The service returns a session token. It is 32 random bytes, stored as SHA-256. It expires 90 days after its last use.
  - The plugin keeps the token in the keychain of Obsidian (`app.secretStorage`), for each vault and device. The token is encrypted if the system has that function. It is never in `data.json`. The plugin sends `Authorization: Bearer <token>` on each call.
  - The command **Logged-in devices** lists the sessions of the user and can end one, for a lost device. Each login removes expired sessions.
  - A new login on a device, with a password or a setup link, ends the session that it replaces and its sessions at peers. Thus a token that the device no longer has does not stay valid.
  - If the session of a device was ended, the next sync shows this. It does not tell that there is no connection to the service.
- **Author identity:** the name and the email go into each commit of the user, in all repos. The default email is `<username>@users.noreply.<service host>`. Thus a real address shows in the history of other users only if the user sets one.

**Admin page**

The admin page is at `/admin`. It is a web page that does not use Obsidian. Its layout is the same as the settings window of Obsidian in the default theme, dark or light as set in the system. It has a sidebar of pages with Lucide icons, and a search that filters the rows of the page. Messages show as notices at the top right. The page has these functions:

- **Accounts.** The admin makes accounts with setup links, makes and revokes invites and setup links, resets a login, disables and enables accounts, and ends sessions. The page also shows users, vaults, repos and shares.
- **Vaults.** The admin sets up users without access to their Obsidian. They make, rename and delete a user's vault (only an empty one), and set or clear its repo.
- **Repos.** The admin connects a repo as all users do, through the same endpoints, and is thus its owner. They can copy the deploy key, verify, move, change the key, add and remove owners, and disconnect. The page shows repos that the admin does not own, but never changes them.
- **The repo of a user's vault.** The admin must own the repo. The user becomes a co-owner, and the page explains this as the plugin does. After that, the admin can leave the repo.
- **Shares.** Only the owners share folders, in the plugin (decided on 2026-12-10).
- **Manage, for an account.** The admin can change the author name, the email and the admin role. The username never changes, because peers use it to identify the account. Admins cannot remove their own role. Thus the service always has an admin.
- **Deletion of an account.** The account must be disabled, and an admin cannot delete their own account. The service rejects the deletion while the account is the only owner of a repo. It also rejects it while the account has open shares that it offered, or folders from users of peers. The deletion includes the vaults of the account, its ownerships and the shares to it. Activity keeps its name. An invite that it used stays used.
- **Invites.** An invite can have a label, for example "for Anna". It is always valid for 7 days. The plugin can also make invites.
- **Password.** The admin changes their own password in the page. An account without a password sets its first one without a current password.
- **Status.** This page shows how the service runs: the schema version, Node, the start time, the memory, the open live notes and sockets, and the event sockets. The memory is that of the process, and that of the container against its cgroup limit. The page also shows the age and the size of the last database snapshot, and the hour of the automatic save at night.
- **The condition of each repo.** The repos table shows the unsaved files, the last fetch, the automatic save setting, and the last error of an automatic save.
- **Plugin versions.** The plugin sends its version in the header `x-vault-colab-version` on each request. The sessions table shows it for each device. Thus the admin sees a device with an old plugin before a deployment that must have a newer one.

**Activity** is the audit log, with the newest entries first and 100 at a time. It contains these actions:

- logins and incorrect logins, used setup links, registrations, changed passwords and ended sessions
- all the actions of admins
- vaults that were made, renamed or deleted, and changes of their repo
- repos that were connected, verified, changed or disconnected, and added and removed owners
- shares that were offered, changed, stopped, left or added
- peerings

An entry contains the names of the people and objects. Thus it is still correct after their deletion. It contains no secret: no password, token, code or note content. An incorrect login shows the name of the account only if the account exists. The reason is that an unknown name can be a password in the incorrect field. The service deletes entries after 365 days.

These are the security rules of the admin page:

- It never shows note content or credentials. It shows invite tokens only when they are made.
- It logs in through `/login` and keeps its token only for the browser tab.
- A strict content security policy permits only its own script and style sheet. Its files use `secureHeaders` of Hono with that policy. The page shows all values as text.
- To revoke an invite, disable an account or end a session, the admin must click two times. The second click must be at least half a second after the first. Thus a double click has no effect.

**Vaults**

- After a login in an Obsidian vault, the plugin asks which of the user's vaults this is, or makes a new one. `data.json` contains the selection. Thus the user of a device makes this selection one time for each Obsidian vault.
- **An Obsidian vault always syncs the same vault** (decided on 2026-12-13). There are two reasons:
  - If a different vault syncs into the same folder, all the notes of the first vault go to it. This includes the folders that other users share.
  - If the user changes back to an earlier vault, its notes are possibly not in the folder. The device still has the base of that vault. Thus the sync deletes the notes on all devices.

  Thus the first sync records the vault in `data.json` (`syncedVault`, `synced-vault.ts`). While that vault exists, the device accepts no other vault. **Choose** is not in the settings. A setup link for a different vault of the same user logs in but keeps this vault. A login to a different account or service is rejected before it replaces the session. To use a different vault, the user creates a new Obsidian vault.
- **The identity of a service** is its public key (`GET /federation/v1/about`), not its address. Thus a service can move to a different address. A new service at the old address counts as a different service, because its ids start again and can be the same.
- **After the vault is deleted at the service,** its user can select a different one. The device first deletes all of `state/`, the recorded renames and the live bases. Its files then go to the new vault, as on each first sync.
- After a rejected or unsuccessful login, the session of the device does not change. The login uses a separate client until it is successful.
- A vault without a root repo is permitted. Its own files stay on the device, and only its share mounts sync.

**Connecting a repo**

1. In the settings of the plugin, the user enters the clone URL and the branch. If necessary, they also select a vault that uses the repo as its root. The user becomes the first owner of the repo.
2. **SSH (recommended):** the service makes an Ed25519 key pair for this repo and shows the public key. The owner adds it on their host as a deploy key with write access. Gitea, Forgejo, GitLab and GitHub all have deploy keys. On an SSH server, it is an entry in `authorized_keys`.
3. **HTTPS (alternative):** the owner enters a username and a token. The service can do all that the token permits. Thus the plugin asks for a token that is limited to this repo.
4. The service clones the repo and records the SSH key of the host. To make sure that there is write access, it pushes a probe ref `refs/vault-colab/probe` and deletes it again.
5. An empty repo is permitted. The first sync from a vault that uses it as its root becomes the `Initial import` commit.

**Co-owners.** An owner can add a different user as an owner by username. Co-owners can use the repo as a vault root, share its folders and manage its credential. Their commits contain their own names. All owners have the same rights. Each of them can remove each other, also the owner who connected the repo.

The folder `.obsidian/plugins/` syncs as all other folders. Thus an owner can change the plugin code that Obsidian runs on the devices of all other owners. All persons with push access on the host can also do this. The plugin tells this and asks before it adds an owner.

An owner can change the URL, change the key, or disconnect the repo at all times. They use **Manage this vault's repo** in the plugin, which is also in its settings. There, they can also set the size alert step, and add or remove owners. Before a disconnect, all the shares of the repo must be stopped. Thus the next sync of the recipients removes the folders correctly. If the owner removes the deploy key on the host, the service no longer has access.

## Data model

The service keeps its tables in SQLite, and one full bare clone for each connected repo. Only the Git repos and their clones contain note content.

The service never uses an id again. All the tables with ids that the API gives out use `AUTOINCREMENT`. Thus a new row never gets the id of a deleted row. This is necessary because the plugin keeps its sync state by mount id. The HTTP cache of a device can also still contain answers for an old id. If a vault moves to a different repo, it gets a new root mount. Its first sync then uploads the files, and does not read them as deleted on the remote side. Schema version 5 made these tables again. Each table starts 1000 ids after its highest id, because of ids that were deleted before.

**users**

| Column | Type | Notes |
| --- | --- | --- |
| `id` | integer | Primary key |
| `username` | text | Unique |
| `password_hash` | text | Argon2id. Empty for an account without a password, which logs in with setup links |
| `author_name`, `author_email` | text | In all the commits of the user |
| `is_admin` | boolean | |
| `state` | text | `active`, `disabled` |
| `invited_by` | integer | References `users` |

**invites**

| Column | Type | Notes |
| --- | --- | --- |
| `token_hash` | text | Primary key, SHA-256 of the invite token |
| `created_by` | integer | References `users` (an admin) |
| `expires_at` | timestamp | 7 days after the invite is made |
| `used_by`, `used_at` | integer, timestamp | Set when a user uses the invite. An invite is valid for one use. `used_at` controls this, because `used_by` is cleared when its account is deleted |
| `label` | text | Optional, for example "for Anna", for the admin page |

**setup_codes**

| Column | Type | Notes |
| --- | --- | --- |
| `id` | integer | Primary key |
| `code_hash` | text | Unique, SHA-256 of the code in the setup link |
| `user_id` | integer | References `users`: the account of the link |
| `vault_id` | integer | References `vaults`, or null: the vault for the device |
| `created_by` | integer | References `users`: the admin, or the user for their own device |
| `expires_at` | timestamp | 7 days after the code is made, or 15 minutes for a code from the user |
| `used_at`, `used_device` | timestamp, text | Set when the link is used. A link is valid for one use |

**sessions**

| Column | Type | Notes |
| --- | --- | --- |
| `id` | integer | Primary key, identifies the session in the list of sessions |
| `token_hash` | text | Unique, SHA-256 of the token |
| `user_id` | integer | References `users` |
| `device_name` | text | From the plugin, for the list of sessions |
| `client_version` | text | The last plugin version that the device sent in `x-vault-colab-version`, for the admin page |
| `last_used_at`, `expires_at` | timestamp | Expires 90 days after the last use |

**audit_log**

| Column | Type | Notes |
| --- | --- | --- |
| `id` | integer | Primary key. The admin page uses it to load older entries |
| `at` | timestamp | Indexed. Entries older than 365 days are deleted, a maximum of one time each hour |
| `actor` | text | The username of the person who did the action. Null if no user was logged in |
| `action` | text | For example `account.created`, `login.failed`, `repo.disconnected` |
| `target`, `detail` | text | The object of the action and its details, by name. Never a secret or note content |

**vaults**

| Column | Type | Notes |
| --- | --- | --- |
| `id` | integer | Primary key |
| `user_id` | integer | References `users` |
| `name` | text | Unique for each user |

**repos**

| Column | Type | Notes |
| --- | --- | --- |
| `id` | integer | Primary key |
| `url`, `branch` | text | Clone URL and branch |
| `auth_kind` | text | `ssh` or `https`. `none` only on a service that is started for tests (Development and testing) |
| `secret_enc` | blob | The SSH private key or the HTTPS token, encrypted with AES-256-GCM and the master key |
| `public_key` | text | Only for SSH. The owners can see it |
| `host_key` | text | The recorded SSH host key |
| `known_head` | text | The last head that the service fetched or pushed |
| `size_bytes` | integer | The packed size of the clone after the last fetch or push, for the size alert |
| `size_alert_step` | integer | The number of bytes between warnings, default 1 GB |
| `state` | text | `unverified`, `ok`, `no_push`, `unreachable` |

**repo_owners**

| Column | Type | Notes |
| --- | --- | --- |
| `repo_id`, `user_id` | integer | Together the primary key: many users for each repo, many repos for each user |
| `added_by` | integer | References `users` |

**shares**

| Column | Type | Notes |
| --- | --- | --- |
| `id` | integer | Primary key |
| `repo_id` | integer | References `repos` |
| `path` | text | The folder in the repo, normalized, with `/` at the end |
| `created_by` | integer | The owner who offered it |
| `recipient_id` | integer | References `users` |
| `mode` | text | `rw` or `ro` |
| `state` | text | `offered`, `active`, `broken`, `revoked` |
| `created_at`, `accepted_at`, `revoked_at` | timestamp | |

**mounts**

| Column | Type | Notes |
| --- | --- | --- |
| `id` | integer | Primary key, the id in all sync calls |
| `vault_id` | integer | References `vaults` |
| `kind` | text | `root` or `share` |
| `repo_id` | integer | Root mounts: the repo at the vault root |
| `share_id` | integer | Share mounts: the accepted share |
| `name` | text | Share mounts: the name of the top-level folder |

These are the constraints:

- A vault has a maximum of one root mount. Only an owner of the repo can make it.
- The name of a share mount is unique in its vault. It must not be the name of a top-level folder in the root repo of the vault.
- A recipient can mount the same share into more than one of their vaults, but only one time into each (`409 already_mounted`). Two folders with the same files sync against each other.
- There is a maximum of one active or offered share for each (`repo_id`, `path`, `recipient_id`).

**live_documents** and **live_grants** (Live co-editing)

| Column | Type | Notes |
| --- | --- | --- |
| `live_documents.id` | text | Primary key, the opaque document id |
| `live_documents.repo_id`, `path` | integer, text | The file in the repo. Unique together |
| `live_grants.user_id`, `document_id`, `mount_id` | integer, text, integer | Together the primary key: the ids that `POST /mounts/{id}/live` gave to a user, and the mount for each |
| `live_grants.issued_at` | timestamp | |

A grant only identifies the mount. When a connection opens a document, the service applies the access rules of the mount again. Thus a grant has no effect if its share ended or its mount was removed.

**live_state** and **live_updates** (Live co-editing, crash safety)

| Column | Type | Notes |
| --- | --- | --- |
| `live_state.document_id` | text | Primary key, references `live_documents` |
| `live_state.base_sha`, `base_text` | text | The last blob that agreed with the document, and its text |
| `live_state.snapshot` | blob | The full Yjs state of the document at its load or its last commit |
| `live_state.typed` | text | The number of bytes that each user typed after the last commit, as JSON, for the author |
| `live_updates.document_id`, `user_id`, `data` | text, integer, blob | All the Yjs updates after the snapshot, in sequence. `user_id` is empty for the updates of the service |

When a document is committed and closed, the service deletes its rows in these two tables.

**Clones.** There is one full bare clone for each repo, with all the history and all the blobs. It is at `clones/<repo id>.git` in the data directory of the service. An upload from a device ([Large files](#large-files)) is in `uploads/` there only during the transfer. The service makes that folder empty when it starts. Each clone also contains the working copy of its repo, with the changes that are synced but not saved ([Working copy and Save](#working-copy-and-save)). The backup of the working copy is a ref on the host of the repo. If a clone is lost, the service fetches it again, with that ref.

**Plugin state, for each device.** The plugin keeps its state in its own folder, `<config dir>/plugins/vault-colab/`. `data.json` contains the vault id, the vault that it synced, and settings, for example the ignore list. The folder `state/` contains the sync state. These two do not sync. The session tokens of the home service and of the peers are in the keychain of Obsidian, as the entry `vault-colab-tokens`, and not in `data.json`. The code files of the plugin (`main.js`, `manifest.json`, `styles.css`) sync as all other files. `state/` contains:

- for each mount: the head commit at the last sync, and a map `path → {sha, size, mtime}`
- for text files: a copy of the base content, thus merges operate offline
- the renames from the `rename` event of the vault after the last sync

## Service API

The plugin uses a JSON API with approximately twenty-five endpoints. All the endpoints must have a session. The only exceptions are the registration with an invite and the login. Before the service uses a clone for a mount request, it does the path check in Access rules. All answers contain `Cache-Control: no-store`. The reason is that `requestUrl` of Obsidian uses the HTTP cache of Chromium. That cache keeps note contents on the disk, and uses a `410` for a revoked mount again without a time limit.

| Method and path | Caller | Function | Git work |
| --- | --- | --- | --- |
| `POST /invites`, `DELETE /invites/{id}` | admin | Make an invite link, with an optional `label`, or revoke an unused link | none |
| `POST /register` | user of an invite | `{invite, username, password, author_name, author_email}` makes the account | none |
| `POST /login`, `POST /logout` | all users | Make or end a device session | none |
| `POST /setup` | user of a setup link | `{code, device_name}`: a session of the account of the link, and the vault in the link | none |
| `POST /setup-links` | all users | `{vault_id}`: a setup link for a second device of the user, with its QR code, for 15 minutes. It revokes the user's earlier unused links | none |
| `GET /me` | all users | The profile, the vaults with their mounts, the owned repos, the offered shares | none |
| `GET /users` | all users | The users with whom a folder can be shared here: the other active accounts of this service, with the username and the author name, never an email. Not for users of peers | none |
| `GET /sessions`, `DELETE /sessions/{id}` | all users | List the logged-in devices of the user. End a session, for example of a lost device | none |
| `PATCH /me` | all users | Change the author name, the email or the password. A new password ends all other sessions of the account, here and at peers. An account without a password sets its first one without the current one | none |
| `POST /vaults`, `PATCH /vaults/{id}`, `DELETE /vaults/{id}` | user of the vault | Make, rename or delete a vault. The deletion removes its mounts, never a repo. | none |
| `POST /repos` | all users | Connect `{url, branch, auth_kind}`. The caller becomes the owner. For SSH, it returns the public key. | none |
| `POST /repos/{id}/verify` | repo owner | Clone, record the host key, push a probe | `git clone --bare`, `git push` and deletion of `refs/vault-colab/probe` |
| `PATCH /repos/{id}`, `DELETE /repos/{id}` | repo owner | Change the URL, the branch, the credential or the size alert step. Disconnect, which is rejected with `409 repo_shared` while one of its folders is shared | verify again after a change |
| `POST /repos/{id}/owners`, `DELETE /repos/{id}/owners/{user}` | repo owner | Add or remove a co-owner. It is not possible to remove the last owner. | none |
| `PUT /vaults/{id}/root` | user of the vault, repo owner | Set or clear the root repo of the vault | none |
| `POST /shares` | repo owner | Offer `{repo_id, path, recipient, mode}` | `git ls-tree` to make sure that `path` exists |
| `GET /shares` | all users | The shares of the user's repos, and the shares that are offered to the user | none |
| `PATCH /shares/{id}`, `DELETE /shares/{id}` | repo owner or recipient | The owner changes `mode` or revokes the share. The recipient leaves it | none |
| `POST /shares/{id}/mounts` | recipient | Mount into `{vault_id, name}` | `git ls-tree` of the root repo of the vault, to reject a name that is in use |
| `PATCH /mounts/{id}`, `DELETE /mounts/{id}` | user of the vault | Rename a share mount, or remove it from this vault | none |
| `GET /mounts/{id}/tree` | user of the vault | `{head, files:[{path, sha, size}]}`, with paths relative to the mount | `git fetch`, `git ls-tree -r -l <head> -- <path>` |
| `GET /mounts/{id}/blob/{sha}` | user of the vault | The raw content as a stream, only if `sha` is in the current subtree of the mount. With `?offset=&length=`, only that part, with a maximum of 4 MiB | `git cat-file blob <sha>` |
| `POST /mounts/{id}/blobs/{sha}?size=&offset=` | user of the vault, `rw` for shares | A piece of a file that is too large for an inline change, as raw bytes: `{received}`, or `{sha, size}` after the last piece ([Large files](#large-files)) | `git hash-object -w <file>` |
| `GET /mounts/{id}/tree` also answers `unsaved` | | The paths of the mount that are different from the branch (Working copy and Save) | |
| `POST /mounts/{id}/changes` | user of the vault, `rw` for shares | Apply changes to the working copy. Returns its new `head` | see below, without the push |
| `POST /mounts/{id}/save` | user of the vault, `rw` for shares | Commit the unsaved changes of the mount to the branch: `{head, saved, commit}`. With `{paths}`, only those | fetch, build, `git push` |
| `GET /mounts/{id}/unsaved` | user of the vault | The unsaved files of the mount, each with `{path, change, old_sha, new_sha, old_size, new_size, changed_by}` (Reviewing before a save) | `git diff-tree` |
| `POST /mounts/{id}/revert` | user of the vault, `rw` for shares | `{paths}`: change these unsaved files back to the version on the branch, for all devices: `{head, reverted}` | build the working copy |
| `GET /vaults/{id}/heads` | user of the vault | The working copy `head` and the `unsaved` count of each mount, for automatic sync | fetch a maximum of one time in 60 s |
| `POST /mounts/{id}/live` | user of the vault | `{path}` of a Markdown note in the mount: `{id, mode}`, the id of its live document, and `ro` for a read-only share (Live co-editing) | none |
| `GET /live` (WebSocket) | user of the vault | The live documents, through Hocuspocus | see Live co-editing |
| `GET /events` (WebSocket) | all users | Tells devices which mounts have a changed working copy, thus they sync (Events) | none |
| `GET /admin` | all clients | The admin page. It logs in through `/login`, and the user must be an admin | none |
| `/admin/…` | admin | JSON for the page. `invites`. `users`: make, change, delete, disable, enable, and for one user `setup-links` (also with `reset`) and `vaults`. `vaults/{id}`: rename, delete while empty, and `root`, which sets a repo of the admin and makes the user its co-owner, or clears it. `setup-links`: list, revoke. `sessions`: end. `overview` of vaults, repos and shares. `status`. `audit`, with `?before=<id>` for older entries | unsaved count for each repo, no fetch |

Root mounts and share mounts have ids from the same table. Thus all sync calls have the same form.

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

The changes of a device go into the working copy of the repo. The service uses the steps below without the push. A save also pushes ([Working copy and Save](#working-copy-and-save)).

1. Add the path prefix of the share to each path, and get the lock of the repo. Only one commit for each repo runs at a time.
2. Run `git fetch`. Then make sure that each `sha` is the current blob at its path, and that a `create` path is free. If not, return `409` with the paths. The plugin then syncs again.
3. Build the commit without a working tree. Git runs with `GIT_LITERAL_PATHSPECS=1`. Thus a note with the name `:idea.md` or `[draft] *.md` is that file, and never a pathspec.
   1. Run `git hash-object -w` for new content. An uploaded file is already in the clone.
   2. Read a temporary index (`GIT_INDEX_FILE`) from the head, and change it with `git update-index`.
   3. Run `git write-tree` and `git commit-tree`.
4. Set the author to the name and email of the user who edited. Set the committer to `Vault Colab <noreply@<service host>>`. An example of the message is `Anna: 4 files via Vault Colab`.
5. Push with the credential of the repo, never with force. If the host rejects the push because of a different push, go back to step 2, a maximum of three times.
6. Store the new head in `known_head`, update `size_bytes`, and return the head.

The plugin sends a maximum of 50 changes or 8 MiB of inline content in one request. It divides larger change sets into more than one request. A file larger than 1 MiB goes as an upload, which does not count in these two limits. The service gives these limits in `GET /me` as `limits` (`max_commit_bytes`, `max_inline_bytes`, `max_piece_bytes`, `max_changes_per_commit`, `max_file_bytes`), and the plugin uses them.

**Large files** (built on 2026-12-11, in pieces from 2026-12-12. The tests on the devices are in [large-files-plan.md](large-files-plan.md)). The new content of a change has one of two forms. It is inline as base64, or it is a `blob`: the sha of a file that the same user uploaded as raw bytes to the same repo in the last hour. With JSON and base64, the service has a file in memory more than one time. An upload is never fully in its memory.

The plugin uploads a file above 1 MiB (`max_inline_bytes`) in pieces of 4 MiB (`max_piece_bytes`). It downloads a file above 4 MiB in pieces of the same size. The reason is `requestUrl` of Obsidian. On phones and tablets, it uses all the memory at a size between 16 and 50 MiB in one request. The sha identifies the transfer in the two directions. Thus there are no transfer ids, and an interrupted transfer continues where it stopped.

- **Sending.** `POST /mounts/{id}/blobs/{sha}?size=&offset=` accepts a piece.
  - `200 {received}` asks for the next piece.
  - `201 {sha, size}` tells that the file is complete and that a change can use it.
  - `409 upload_offset` with `received` gives the position to continue. This occurs after an interruption, a restart of the service, or a lost answer. The service first reads the unused piece to its end. If not, the device sees a closed connection and not the answer.
  - `409 upload_mismatch` tells that the uploaded data has a different sha. The service deletes the data.
- **The sequence of changes.** The plugin hashes the file again before it sends it. If the file changed after the scan, it waits for the next sync. Small changes go first and large files after them. Thus a note does not wait for a video. Only deletions wait for the first large file. Without other changes, they can make a shared folder empty, and the service rejects this.
- **The service** adds the pieces to a file in `uploads/`, and removes the data of an incomplete piece. It stores the full file with `git hash-object -w <file>` and the lock of the repo. Git reads the file from the disk, which it does not do with stdin. An upload that no device continues or uses ends after one hour. A restart ends all uploads. If a body stops too early, the answer is `400 cut_off`, only for the access log. If a body has no progress, the answer is `408 upload_stalled`.
- **Only the user's own upload.** A change can use only a blob that its user uploaded, and never a blob that is only in the clone. Without this rule, a sha from a different source can copy a file from outside a shared folder into it. Thus the service also never tells that an upload is complete because the clone has the blob. If a change uses a blob that the service does not have, for example after a restart, the answer is `409 upload_missing`. The plugin then syncs again and uploads the file again.
- **Receiving.** `GET /mounts/{id}/blob/{sha}?offset=&length=` answers a part. Git cannot seek. Thus the service reads a blob from its start for each piece. This is a small quantity of work for 100 MiB, but minutes of work for 500 MiB. The pieces go into `state/incoming/<mount id>/<sha>`, which never syncs. A file moves into the vault only if it is complete and its data on the disk has the correct sha. The plugin downloads a damaged file one more time.
- **Taking its place** (`sync/incoming.ts`). `rename` of Obsidian does not replace a file. Thus the old file first moves to a different path, and its own path is empty for a moment. If Obsidian closes at that moment, the next scan finds a deletion and sends it to all devices. To prevent this, a move record in the same folder tells which move is in progress. It is there from before the first move until the new base is on the disk. Each sync first completes or undoes the moves in these records. Tests stop a sync after each of its steps. Tabs that showed the old file become empty, and the plugin opens the new file in them.
- **The plugin has a large file fully in memory** while it hashes or sends the file. For 100 MiB, this is possible on a phone. The plugin never merges a large file. It moves or copies the file on the disk and not through memory, for example for a conflict copy.
- **During the transfer,** the status bar shows `sending talk.mp4, 40%`. A phone or tablet shows a notice.
- A user of a peer sends to the service that has the folder, through the federation session, as for all other changes.

**Fetching.** The service fetches before tree reads, a maximum of one time in 60 seconds for each repo (`VAULT_COLAB_FETCH_INTERVAL_MS`), and before each save. Thus a push from a different Git client shows at the next sync, as all other remote changes. The service does not fetch while no device asks. If the devices are idle and there is no open live note, the next request is their 5-minute sync. If **Sync now** runs before the end of the interval, the answer comes from the last fetch.

After each fetch, the service records the packed size from `git count-objects -v`. The blob check (Access rules, step 5) uses the subtree that the tree read listed at the same head. Thus the blob reads of a sync list the tree one time for each head, and not one time for each file.

## Sync algorithm

Automatic sync, **Save** and **Sync now** all run the same sync. It does a three-way comparison for each file in each mount of the current vault, against the working copy (Working copy and Save). It syncs the root mount first, and then the share mounts in the sequence of their names. If one mount has an error, the others continue.

1. **Scan local.** List all the files in the folder of the mount through the file-system adapter of Obsidian (`app.vault.adapter.list`, recursively). The vault API hides folders with a dot, for example `.obsidian/`. For the root mount, skip the folders of share mounts, and `data.json` and `state/` of the plugin. Normalize each path to NFC. Hash each file as a Git blob, `sha1("blob <size>\0" + content)`. If the size and the mtime are the same as in the base, use the hash from the base.
2. **Read remote.** `GET /mounts/{id}/tree` returns `head` and the remote hashes.
3. **Classify.** Compare base B, local L and remote R for each path with the table below.
4. **Pull.** Download the changed blobs and write them through the adapter. Update the base of each pulled file immediately. See **Files that change during a pull** below.
5. **Push.** Send all the local changes of this mount in one `POST /mounts/{id}/changes`. Each update, rename and deletion contains the expected remote `sha`.
6. **On 409,** go back to step 2. The pulled files are already recorded. Thus a retry does only the remaining work. After three retries, stop and show a notice.
7. **On success,** store the new `head`, and set the base of each pushed file to the pushed content.

| Local (L and B) | Remote (R and B) | Action |
| --- | --- | --- |
| not changed | not changed | none |
| changed | not changed | push update |
| not changed | changed | pull |
| changed | changed, R = L | record as base |
| changed | changed, R ≠ L | merge (Conflict handling) |
| deleted | not changed | push delete |
| not changed | deleted | delete local |
| deleted | changed | pull: an edit has priority over a deletion |
| changed | deleted | push create: an edit has priority over a deletion |
| deleted | deleted | remove the base |
| new, no base | not there | push create |
| not there, no base | new | pull |
| new, no base | new, R ≠ L | merge with an empty base |

**Files that change during a pull.** The sync does a check after the download of a file, immediately before it writes over the file or deletes it. It compares the size and the time of the file with those of the scan (`mustBeUnchanged`). If the file changed, the sync writes nothing and the run starts again. Thus the typed text goes through the merge, as all other edits do. The same rule applies to a merge and to a conflict copy. Before 2026-12-12, a pull did this check only before the download, and a merge did no check. Text that was saved during a download was then lost. If text is only in an open editor, Obsidian merges it when the file changes.

A blob can be missing in the mount on the service (`404 blob_not_in_mount`). This means that the file changed again in the working copy after the tree was read. It frequently occurs while other users type. In the two conditions, the sync skips the file and completes the other files. The run then starts again from step 1, a maximum of three times. After that, it ends without an error and does not record its head. Thus the next event starts a new sync.

**Renames.** The plugin records the `rename` events of the vault between syncs. If the remote file at the old path did not change, the rename goes out as a `rename` operation. The history then keeps the identity of the file. If it changed, the plugin sends a deletion and a new file. A move between two mounts is always a deletion in one mount and a new file in the other. If the sync of a mount has an error or is paused, the mount keeps its recorded renames for the next run. Renames that occur during a sync also stay for the next run.

**Config folder.** `.obsidian/` syncs as all other folders, with themes, snippets, and the code and `data.json` of all the plugins. The only exceptions are `data.json` and `state/` of this plugin. Obsidian reads most settings and plugin code only when it starts. When a sync pulls a file in `.obsidian/`, the plugin offers to reload Obsidian. It asks only one time while the question is open. Later syncs do not wait, because the question can stay open for hours on a phone.

**First sync on a device.** There is no base. Thus all the files are new on the two sides. Files with equal hashes become the base, and different files go through the merge. This does not apply to the config folder. There, the version of the vault replaces the version of the device without a conflict copy, and a notice lists the files (decided on 2026-12-11).

A device that joins a vault uses its settings and plugins. The device's own files are the defaults from a new installation of Obsidian, BRAT and the plugin, or they come from a different vault. Without this rule, a conflict copy of each file goes to all the devices and to the repo. Examples are `app.json`, `community-plugins.json`, or `main.js` of a plugin in a different build. Files that only the device has, for example the folder of BRAT, are uploaded. Notes always go through the merge and get conflict copies, because they are the work of the user.

With an empty repo, the first sync only uploads, and the commit is the `Initial import`. Each device keeps its own base. Thus a laptop and a phone of one user are two clients of the same mount.

**Feedback.** An item in the status bar shows the time of the last sync and the counts (pulled, pushed, conflicts). A notice lists the files for which an action is necessary.

## Conflict handling

Text files merge automatically when the edits do not overlap. In all other conditions, the sync makes a conflict copy. Thus no work is lost. Two people frequently edit the same note between two syncs. Thus this is an important part of the system, and not a rare condition.

- **Text files** (`.md`, `.txt`, `.canvas`, `.base`, `.csv`, `.css` and `.json`, in `sync/merge.ts`): a three-way line merge of B, L and R with a diff3 implementation (`node-diff3`). After a successful merge, the plugin writes the result locally and pushes it as an update with `sha` = R.
- **Edits that overlap:** the remote version stays at the path. The local version becomes `<name> (conflict <date> <user>).<ext>` in the same folder. The plugin pushes the two files. Thus the other side also sees the conflict.
- **`.canvas`** merges card by card first (decided on 2026-12-09, `mergeCanvas` in the shared package).
  - The arrays `nodes` and `edges` merge three-way by `id`, and each card merges field by field. Other top-level keys merge as one value.
  - If two people each add a card, the two cards stay. A line merge cannot do this. Obsidian writes one card on each line, and the two people change the comma on the line before their card.
  - If one person moves a card and the other edits its text, the two changes stay.
  - An edit has priority over a deletion. Edges to a deleted card are removed.
  - The merge stops only if the two sides changed the same field of the same card to different values.
  - The result keeps the layout of the local file. This is the layout of Obsidian, with one card on each line, or usual JSON with its indent.
  - If the card merge stops, the plugin uses the line merge. If the branch changes below an unsaved canvas, the service merges only by card.
- **Other JSON:** after a line merge without conflicts, `JSON.parse` must accept the result. If not, the plugin makes a conflict copy.
- **`.base`:** Bases are in YAML. After a line merge without conflicts, `parseYaml` of Obsidian must accept the result. If not, the plugin makes a conflict copy. The plugin gives `parseYaml` to the sync engine. Thus the engine does not import Obsidian.
- **Binary files,** and all files above 4 MiB: they never merge. The remote version stays at the path, and the local version becomes a conflict copy.
- **An edit and a deletion:** the edit has priority (see the table in Sync algorithm). The deleted file comes back with the edit.

**Workspace files.** `.obsidian/workspace.json` and `workspace-mobile.json` change with each click and are different on each device. Thus they are on the ignore list by default (Rules for edge cases) and do not sync. If a device removes them from the list, they never make conflict copies. The local version has priority, and the plugin pushes it.

The plugin never writes conflict markers (`<<<<<<<`). They make rendered notes and JSON files incorrect.

**Resolving a conflict.** **Show conflicts**, and **Resolve conflict** in the file menu of a copy, open a separate view. Its code is in `obsidian/conflict-view.ts`, its logic in `conflicts.ts`, and its styles in `styles.css`.

The view finds the original from the name of the copy (`parseConflictPath`) and compares the two files line by line. It marks the words that are different, because a paragraph is one line in Markdown. There is no base at that time. Thus each difference is a change for which the user selects the original, the copy or the two together. The names of the sides are not "mine" and "theirs". The copy can come from a different user, or the two versions can come from two devices of the same user.

No choice is made before the user makes one. Thus the user sees all the text. The columns stack by the width of the view and not of the window. This is correct for phones, side panes and splits.

- **Done** writes the result and then deletes the copy. With this sequence, an error between the two steps causes no loss of data. It first saves the open editors of the two files and reads the files again. If one of them changed after the choices were made, it writes nothing. The view then shows the new state, and keeps the choices for changes that are still there. The edit and the deletion sync as all other changes, and a live note gets the result live.
- **Canvases, Bases and JSON** do not have "both". Done is not available while the selected lines do not parse.
- **Pictures, PDFs, text that is not UTF-8, and text above 1 MiB:** the user selects one version.
- **The original does not exist:** the copy gets its name, or is deleted. **Read-only share:** only the copy can be deleted.
- The view does not list copies in hidden folders, for example `.obsidian/`. Obsidian does not include them in the files of the vault.

The owner can always restore an older version from the history of the repo on their Git host.

## Access rules and security

The service applies all the access rules and is the only part that has the credentials. Recipients never get a credential for the owner's repo, or its address. All reads and writes go through the clone of the service, after the checks below. Steps 2 to 5 are in one module, `domain/mounts.ts`, which has its own tests (`test/mounts.test.ts`). All the routes that read or write notes use this module.

**For each request**

1. Find the session from the bearer token. If there is no session, or it is expired, or the account is disabled, the answer is `401`.
2. Find the mount. It must be in one of the caller's vaults. For a root mount, the caller must also be an owner of its repo. For a share mount, the share must be `active`, with the caller as the recipient. In all other conditions, the answer is `404`. Thus a user cannot find other mounts or shares.
3. The answer to a write on an `ro` share is `403`.
4. **Path check** on each `path` and `from_path`:
    - Reject empty segments, `.` or `..`, a `/` at the start, a backslash and NUL. Also reject a segment with the name `.git`, or a name that HFS+ or Windows reads as `.git`. These names have invisible characters in them, or dots or spaces after them, or are `.git::…` or `git~1`.
    - Normalize to NFC.
    - Add the share path at the start, and make sure that the result still starts with it.
    - For a root mount, reject paths in the folders of share mounts.

    The same check applies to all the paths that the service reads from a tree. All persons with push access to a repo can write tree entries with the name `..` or `.git`, and many hosts accept them. Without the check, such an entry goes to a recipient as `../file`, outside the shared folder. The service does not include these entries in trees and blob reads. The plugin examines each path again before it writes to the disk. After the sync, it lists the paths that it rejected.
5. For a blob read, the `sha` must be in the subtree of the mount at the current head.
6. In one mount, reject two paths if only their letter case is different. macOS and Windows cannot store the two files. The answer is `409 case_collision` with the two paths. The plugin does not include those paths in that sync, syncs all the other files, and lists the paths in a notice.

**What a recipient can and can't see**

| Can see | Cannot see |
| --- | --- |
| The current files in the shared folder | Commits, messages, authors, diffs, older versions |
| The username of the owner and the name of the shared folder | Other paths in the owner's repo, or the host of the repo |
| That `head` changed between syncs | The other recipients of the folder |

**Who sees whom.** The share dialog suggests recipients. Thus all the users of a service can list its other active users, with the username and the author name (2026-12-12). Peers already had this function. A remote user cannot list them.

**Credentials**

- The service has push access to all the connected repos. Thus it is the most valuable target in the system. The stored credentials are encrypted with a master key from the secrets of the deployment. The key is never stored together with the database.
- SSH deploy keys are the default, because each key opens only one repo. An HTTPS token gives all the access that its owner permitted. Thus the plugin asks for a token that is limited to that repo.
- A credential never goes to a different host automatically. All the owners can change the URL. If an HTTPS repo moves to a different scheme, host or port, the same request must contain a username and a token. Without this rule, a co-owner can get a token that a different owner entered. An SSH deploy key can stay, because the authentication does not show the key.
- The service records the SSH key of each host at the first connection. If the key changes, the service stops with `unreachable`.
- The service rejects a repo URL if git can read it in a different way than the service. These are URLs with a backslash, spaces, `?` or `#`, or of the form `helper::address`. It also rejects an HTTPS URL with a username, because the token in it is then stored and logged without encryption. Git can use only the protocol of the repo.
- An error about the host of a repo contains the host and the repo. Thus the recipient of a share gets only the code of the error.
- The service never pushes with force. Thus it cannot delete history, also with a credential that permits this.
- The edit of a recipient uses the credential of the owner, but only through a commit that the service made from examined paths. The recipient cannot run other Git commands with it.

**Trust boundaries**

- TLS ends at Caddy. The connections to Git hosts use SSH or HTTPS.
- **Private hosts.** The host of a repo must not be a private address (loopback, private ranges, link-local, unique local). The admin can permit hosts in `VAULT_COLAB_PRIVATE_GIT_HOSTS`. Without this rule, an owner can make the service connect to hosts to which only the service has access, and read the error.
  - When a user adds a repo or changes its URL, the service examines the text of the URL. A verify also examines all the addresses of the host name.
  - If an IPv6 address represents an IPv4 address, the rules for the IPv4 address apply.
  - Git does not follow HTTPS redirects.
  - There is no protection against a name that gets a different address after the verify.
- The operator of the service can read all the connected vaults. This is accepted (Non-goals).
- After the owner revokes a share, the change applies to the next request of the recipient, because each call examines the state of the share.
- **Rate limits** are token buckets. They permit a group of requests up to the limit and fill again in one minute.
  - Each user has 60 commit requests and 600 other requests in one minute. Uploads are in the second group.
  - `/login`, `/register` and `/setup` permit 10 attempts in one minute for each client address. `/login` and a change of the password permit 10 for each username.
  - An IPv6 client counts by its /64 network, because one connection has that number of addresses or more.
  - Above a limit, the answer is `429 rate_limited` with `Retry-After`. The plugin waits and tries again. Thus a large first sync becomes slower, but does not stop.
  - Behind Caddy, the client address is the last `X-Forwarded-For` entry (`VAULT_COLAB_TRUST_PROXY=1`). The buckets are in memory.
- **Memory before a login.** The container has 256 MiB. Thus there is a limit on the data that a client can keep in the memory of the service before its login. Each client address can have 100 WebSockets, and 100 incomplete request bodies of 64 KiB or less. Each `/live` socket can send 256 KiB before the authentication of its first document. The limits are for each address. Thus many addresses together can use more than the memory. The container then starts again.
- **Memory after a login.** For all the users together, the changes in progress use a maximum of two of the largest bodies. The plugin waits after the `429` and tries again.
- **File transfers.** One user can have 6 downloads and 16 uploads at the same time, and all the users together 12 and 32. Above that, the answer is `429`, and the plugin waits. A transfer without progress for 30 seconds ends (`http/transfers.ts`). The reason is that a phone that loses its network frequently does not close the connection. Its download then uses a git process and approximately 4 MiB without a time limit. Its upload prevents the next attempt for the same piece.

  In a test on 2026-12-12, in the image with 256 MiB, 64 downloads without a reader stopped the service. 280 incomplete uploads also stopped it. With the limits, the service uses approximately 150 MiB with 280 of each.
- **Maximum file size:** 25 MiB by default, set with `VAULT_COLAB_MAX_FILE_MB` (1 to 2048). The service never has a file larger than 1 MiB fully in memory ([Large files](#large-files)). All its git processes have `core.bigFileThreshold` at 1 MiB. Thus git stores, packs and pushes such a file as a stream. Without this, git has the file in memory approximately two times to look for deltas. These are the measurements:
  - 2026-12-11, in the image: the upload of a 100 MiB file added 15 MiB to the idle memory, and its read added 26 MiB. Its save added almost nothing in the processes of the service.
  - The upload, the read and the save of a 700 MiB file were successful in the limit of 256 MiB. Each added less than 30 MiB to the idle memory of 97 MiB.
  - 2026-12-12, on the home server, a Raspberry Pi: the maximum in a test of 75 minutes was 133 MiB, and the value at the end was 89 MiB. The test used three live devices, uploads, and GitHub.
  - 2026-12-12, in pieces, with the same limit: five devices read a file of 500 MiB at the same time, after its upload. The service then used 191 MiB.

  The devices control the maximum. The plugin has a file fully in memory while it hashes and sends it. A test with 100 MiB on a phone and an iPad was successful.
- **Request bodies:** the limit is 64 KB. A commit has a limit of 8 MiB as base64 and 1 MiB for the JSON around it. An upload has the maximum file size as its limit. These two larger limits apply only after the session check. Thus, for a client without a session, the service never buffers more than 64 KB. The service rejects a larger body with `413 body_too_large` when it passes the limit, or immediately if its `Content-Length` shows this (`bodyLimit` of Hono). For an upload, the service counts the bytes while it streams them to the disk (`413 file_too_large`). `bodyLimit` of Hono keeps a body without a `Content-Length` in memory to count it.

### On the public internet

This review was done on 2026-12-12. It included attacks by a person from outside, by a user with bad intentions, by a hostile peer and by a hostile Git host. The tests used the code and temporary instances. The errors that were found are corrected. Each has a test, most of them in `test/survives.test.ts` and `test/security.test.ts`.

**What holds**

- Without a session, a client has access only to the login, `/register`, `/setup`, the files of the admin page, `/healthz` and the federation routes. All the requests of the admin page are only for an admin.
- Passwords use Argon2id with the minimum profile of OWASP. The time of a login is the same for an unknown name, for an account without a password and for all others. Session tokens have 256 random bits. Invites and setup codes have 192. The database contains only their SHA-256, and the service finds them by it. A code is valid for one use.
- After a new password, or after the end of a device's session, the setup links that the user made are also not valid. Thus a lost device cannot use a link to log in again.
- The admin page runs only its own script (`default-src 'none'`). A different page cannot show it in a frame. It shows all values as text, and keeps its token in `sessionStorage`. The API sends no CORS headers.
- The URLs of requests to the service never contain a token or a code. Thus access logs do not contain them.
- The clones of the service are bare. Thus the service does not check out or run files of a repo.

**What the deployment has to do**

- Caddy must forward all paths except `/admin` and `/admin/*`. These must answer only from the LAN or a VPN. The plugin does not use them.
- Set `VAULT_COLAB_TRUST_PROXY=1`. Only Caddy must have access to the port of the service. A client with direct access can set its own `X-Forwarded-For`, and then the limits for each address have no effect.
- Use the container options of `compose.yaml`: read-only, `/tmp` in memory, no capabilities, `no-new-privileges`, and a limit on the number of processes. The smoke test uses the same options.

**What is accepted**

- A person who knows a username can use its 10 logins in each minute. The owner of the name then cannot log in with the password. This has no effect on devices that are already logged in, and a setup link is still valid.
- We trust invited users not to fill the disk or the memory intentionally. There is no storage limit. One user can have 20 sockets with 50 live notes each.
- An incorrect login is an entry in the audit log, which stays for one year. The maximum from one address is approximately 15,000 in one day.
- The administrator of the Docker host can read the master key in the environment of the container.
- A host name that gets a private address only after the verify (see above).

## Rules for edge cases

Each rule is the simpler alternative. Thus there are fewer states that must be correct.

| Condition | Rule |
| --- | --- |
| What can be shared | Only folders, never single files, and never the root of a repo. |
| Nested shares | In one repo, the path of an active share cannot contain the path of a different one. The same folder can have more than one recipient. |
| Re-sharing | Not possible. The plugin offers **Share folder…** only in a root mount with a repo that the user owns. The menu of a folder inside a shared folder has no such item. |
| A mount name that is in use | The name must not be the name of a top-level folder in the root repo of the vault. It also must not be the name of a different mount in that vault. The plugin and the service both make sure of this. |
| A mount name that starts with a dot | Rejected. With the name `.obsidian`, the shared notes go into the config folder, and the root mount no longer syncs that folder. |
| The recipient renames the mount folder | The plugin sees the rename and updates the name of the mount through `PATCH /mounts/{id}`. Nothing moves in the owner's repo. The plugin uses the new name immediately, before the answer of the service. The reason is that a live note in the folder follows the rename immediately. With the old name, the note belongs to the vault's own repo, as a new and empty document, and the editor becomes empty. If the service rejects the rename, the old name and the old folder name come back. |
| The owner renames or moves a shared folder | The plugin prevents this in Obsidian. A notice tells the owner to stop the share first. If the owner does it outside Obsidian, the share becomes `broken` at the next commit or tree read that finds the folder missing. The tree read of a recipient then answers `409 share_broken` and not an empty list. Thus their sync pauses and changes nothing locally. The owner's plugin shows the broken share after each sync. The share is `active` again when the folder is back at its path. If not, an owner stops the share. |
| The owner deletes the shared folder | The same as for a missing path: `broken`. |
| The recipient deletes all the files of a share | Rejected with `409 would_empty_share`. Git has no empty folders. Thus the shared folder goes away for all users and looks broken. |
| A share is revoked or left | At the next sync, the plugin deletes a mount without local changes. It renames a mount with local changes to `<name> (unshared)`. The folder is then part of the vault's own content. |
| Not synced | `.git/`, `data.json` and `state/` of the plugin, `.DS_Store` of Finder, and the paths on the ignore lists of the device and of the repo. Between two Macs, `.DS_Store` only makes binary conflict copies. All other files sync, also `.obsidian/` and `.trash/`. |
| Ignore list | A setting for each device (decided on 2026-12-08), with one pattern on each line, in a subset of the `.gitignore` syntax. A name without a slash matches a file or folder at all depths. A name with a slash is a path from the root of the vault. A slash at the end is a full folder. `*` and `?` match in a name, and `**` matches across folders. Letter case has no effect, and `!` is not available. The device never uploads, pulls or deletes a vault path that matches, and it is never live. The copy in the repo does not change. If a device removes a path from the list, it syncs the path from then on, as a new device does. The default list contains the two workspace files. |
| Ignore list of the repo | A setting for each repo that its owners change (decided on 2026-12-09), in **Manage this vault's repo**. It has the same syntax, with repo paths. The working copy does not accept these paths from any user. The service discards changes to them, and rejects a live document for them (`409 ignored`). `GET /mounts/{id}/tree` answers the list as `ignore`, with mount paths, and devices ignore those paths as if they were on their own list. For a share mount, the list does not include patterns outside the shared folder, and the folder path is removed from the others. An exact conversion of a pattern is not always possible, for example for `**` or for a name that matches a folder above the share. The device then ignores more paths, and never fewer. Thus it never sends changes that the service discards. Files that are in Git stay there, and a device does not change them. Schema version 11 adds `repos.ignore`. |
| Workspace files | `.obsidian/workspace.json` and `workspace-mobile.json`: on the ignore list by default. If they are not on the list, the local version has priority, and there is never a conflict copy. |
| Empty folders | Not synced, because Git does not track them. When a sync deletes the last file in a folder, for example after a rename on a different device, it also deletes the folder. It also deletes parent folders that are then empty, up to the folder of the mount, which stays. A folder that was empty before stays. A folder with other contents, for example an ignored file, also stays. Only a `.DS_Store` has no effect. The sync removes the folder immediately after the deletion, before its downloads. This is necessary where letter case has no effect. If not, a folder that was renamed from `notes` to `Notes` keeps its old name here, and this device renames it back for all users. |
| Line endings | The bytes are stored without conversion. |
| Text that is not UTF-8 | Synced as bytes, as all files, but never merged. If two sides change a text file that is not valid UTF-8, for example an old UTF-16 CSV, the result is a conflict copy. |
| Symlinks and submodules in a repo | The tree listing of the service does not include them. Thus they never go to a device. There is no test of the plugin with a symlink in a vault. |
| Executable bit | A new file is committed without it (`100644`). An existing file keeps its mode through updates and renames. Thus a script that a different Git client made executable stays executable. |
| Large files | The plugin skips files above the maximum file size of the service (25 MiB by default, a server setting), and a notice shows the limit. This also applies to repos with Git LFS ([Git LFS per repo](#git-lfs-per-repo-proposal), not built). A device can set its own lower limit (**Largest file this device syncs**, decided on 2026-12-09), for example for a phone that skips videos and large PDFs. It then does not pull or send larger files. They stay in their location, and the plugin lists them after a sync. This limit does not apply to the config folder (`.obsidian/`). Thus plugin updates and settings still come to the device. There, only the limit of the service applies. |
| Repo grows large | All the owners get a warning in the plugin each time that the packed size of the repo passes the next step. A step is 1 GB by default, and each repo can have its own. The service does not block changes. |
| The owner pushes from a different Git client | Permitted. The next fetch finds the push, and all the plugins see it as a remote change. |
| History rewritten (force push) | The service examines the history after each fetch, for tree reads and commits. If the stored head is no longer an ancestor of the fetched head, the service logs this and accepts the new head. It writes a note for the owners in `state_detail` of the repo. Plugins see the difference as remote changes, and local edits merge as usual. Thus all the devices delete the files that the new history does not contain. The note lists these files, the first five by name, and gives the old commit that contains them. The plugin of each owner shows the note one time on each device, in a notice that stays until a click. Decided on 2026-12-09: there is no pause until an owner accepts the history, as there is at a verify for a moved repo. |
| Branch deleted on the host | If a fetch does not find the branch after the service saw a head, the service keeps the stored head and the working copy. Devices continue to sync with the working copy. Saves answer `409 branch_missing` until the branch is pushed again or an owner sets a different branch, which keeps the unsaved changes. An empty result for a missing branch looks like a deletion of all the files, and makes all the devices empty. A save then starts the branch again with only its own files. |
| Push access lost | The key was removed or the token expired. The repo becomes `no_push`, and commits to it answer `no_push`. The syncs of owners and recipients only pull. The local changes keep their old base and go out at a later sync. The notice shows an owner the URL of the repo and the necessary correction. It shows a recipient only the username of the owner. This continues until an owner corrects the credential and verifies the repo. If a fetch is also not possible, the repo becomes `unreachable`. |
| Repo moves to another host | An owner changes the URL. The service clones the repo again and makes sure that the stored head is in the new history. If it is not, the verify answers `409 history_mismatch`. The repo stays `unverified`, and nothing syncs with it until an owner confirms with `accept_history`. The plugin asks, and tells that all the devices delete the files that are not in the new history. An empty repo at the new URL answers `409 history_missing`, which an owner cannot accept, because it makes all the devices empty. The owner must push the old history there first, or connect the repo as a new one. After a correct move, there is no change for recipients. |
| An owner is removed from a repo | Their vaults lose the root mount for it. Local files stay on their device. It is not possible to remove the last owner. |
| Vault without a root repo | Permitted. Its own files stay on the device, and only its share mounts sync. |
| Offline | The sync shows a notice and changes nothing. Local edits wait for the next run. |

## Deployment

The service is one small container on the owner's server. An Ansible role can deploy it, for example. For a Git host, only the deploy key of each repo is necessary. The disk of the server contains a full clone of each connected repo, with all the history and all the blobs.

- **Role** `vault_colab`, with the prefix `vault_colab_` for all its variables. The files are in `/srv/vault_colab`: the SQLite database, its snapshot in `backup/`, and `clones/`.
- **Database backup.** The live database uses WAL mode. A usual copy of it can be damaged if the service writes at the same time. Thus the service writes a consistent snapshot to `backup/vault-colab.sqlite` with the online backup of SQLite, when it starts and then each hour. It examines each snapshot and then renames it to its path. Thus a reader sees the previous copy or the new one. `node src/backup.ts` writes a snapshot immediately. The backups of the server must contain the snapshot, and never the live file. They do not contain the clones, because the repos are on their hosts.
- **Image:** built from the `Dockerfile` of the repo. It uses Node.js 24.22.3 on Debian trixie (slim), with a fixed tag and digest, and contains `git`, `openssh-client` and `tini`. It runs as a user without privileges, keeps the database and `clones/` in the volume `/data`, and does a health check on `/healthz`. After SIGTERM, it completes the requests in progress and closes the database. The role builds the image on the server at each deployment. It is not in a registry (decided on 2026-12-09).
- **Node built-ins:** the service does not use native modules, because it uses `node:sqlite` and `crypto.argon2`. In Node 24.22.3, `node:sqlite` has the stability 1.2 (release candidate, from 24.15.0). `crypto.argon2` (added in 24.7.0) is part of the stable `crypto` module. The two do not print an experimental warning. `engines` asks for 24.15.0 or newer, and `.node-version` sets 24.22.3 for development. A test shows an error if one of the two APIs gives a warning after a Node update.
- **Network:** the container is in the network of the reverse proxy, and Caddy serves the public name. Connections to each Git host use SSH (port 22, or a different port, for example 2222 for Gitea) or HTTPS. For a Gitea on the same server, the service uses its public name, as for all other hosts.
- **DNS:** one new record for the public name of the service.
- **Secrets**, in the secrets of the deployment, for example Ansible Vault. `vault_colab_master_key` encrypts the repo credentials. The vault is its backup, because a restored database without the key contains only credentials that nobody can read. `vault_colab_admin_password` is for the first admin.
- **Limits:** `mem_limit` is 256m at first, for a server without swap. More memory can be necessary for fetches of large repos and for a maximum file size above the default.
- **Monitoring:** `docker ps` shows the result of the `HEALTHCHECK` of the image on `/healthz`. **Status** in the admin page reads the memory of the container from its cgroup. There is no uptime probe (dropped on 2026-12-09), because devices show when there is no connection to the service.
- **Logs:** the container log has one line for each answered request, `--> POST /mounts/3/changes 200 41ms`. It contains the method, the path, the status and the time, and never bodies or headers (`logger` of Hono). It does not include health checks.
- **Plugin releases:** GitHub releases of the push mirror of this repo. A tag `plugin-<version>` runs `.github/workflows/release.yml`. This builds with `npm run release:plugin` (without a source map) and makes a draft release with `main.js`, `manifest.json` and `styles.css`. After the release is published, BRAT can find it, and devices install and update from it. A release in the community catalog is possible later.

## Working copy and Save

This was decided on 2026-12-08, after the first test with the service on a server, and then built. It was tested against the service, but not in Obsidian at that time. Devices sync automatically, and a commit occurs only when a user saves.

**Why.** Before this, each **Sync now** was a commit, and each pause in a live note was also a commit. A file came to the other users only after the two sides used **Sync now**. Until then, an image in a live note was a broken link for all other users. Half an hour of live text made a commit at intervals of some minutes or less.

**The working copy.** For each repo, the service keeps a working copy: the files of the branch, with all the changes that are synced but not saved. It is similar to a checkout with changes that are not committed. It is on the service, and all the devices of all users with access share it.

In the clone of the service, it is one commit at the ref `refs/vault-colab/work`. Its parent is the branch head, and its tree contains the files of the working copy. Each change replaces that commit (`git update-ref`). Thus the ref always contains exactly one commit on the branch. The unsaved changes are the difference between the branch head and the working copy. The table `work_changes` records who changed each path after its last save. A repo gets its working copy, without unsaved changes, when the service reads it the first time.

**Syncing against it.** The sync algorithm does not change. It uses the working copy as a replacement for the branch:

- `GET /mounts/{id}/tree` lists the subtree of the mount in the working copy. It answers the commit of the working copy as `head`, and the unsaved paths of the mount as `unsaved`. A blob read compares the sha with that subtree.
- `POST /mounts/{id}/changes` replaces `POST /mounts/{id}/commit` and applies the changes of a device to the working copy. The request is the same. The service compares the expected shas with the working copy, and answers `409` for a difference, as before. It makes the new commit of the working copy with a temporary index, as before, and pushes nothing to the branch. The `/commit` alias for plugins of an earlier version was removed, as Upgrades permits (2026-12-11).
- A tree read does not always fetch, because the working copy already contains the changes through the service. The service fetches a maximum of one time in 60 seconds for each repo, and before each save, to find pushes from other Git clients.
- If there is no connection to a host, the sync does not stop. Devices continue to sync with the working copy, and only saves wait. The same applies to a branch that is deleted on the host. The working copy does not change, and saves answer `409 branch_missing` until the branch is there again.

**Save.** `POST /mounts/{id}/save` commits the unsaved changes of the mount to the branch as one commit:

1. Get the lock of the repo and fetch. If the branch head changed, apply the working copy to the new head (see below).
2. Find the unsaved paths in the mount. For a root mount, this is the full repo. For a share mount, it is only the shared folder. The save of a recipient includes the unsaved changes of the owner in that folder, and nothing outside it. A read-only share cannot save (`403`).
3. Build the commit: the tree of the branch head, with those paths as they are in the working copy, and the head as the parent. Git finds renames by content, as for all commits.
4. Set the author to the user who changed the most bytes of those paths after their last save. Put each other user who changed one of them in a `Co-authored-by:` trailer, as for live notes. The committer is Vault Colab. The message contains the name of the person who saved: `Anna: saved 4 files via Vault Colab`.
5. Push, never with force. If the host rejects the push, go back to step 1, a maximum of three times. Then set the new head as the parent of the working copy (its tree does not change), and clear `work_changes` for the saved paths.

If there are no unsaved changes in the mount, a save answers `{"saved": 0}` and makes no commit.

**When the branch moves**, because of a push from a different Git client, the working copy follows the new head:

- A path without unsaved changes gets the version of the new head.
- An unsaved path that the new head did not change keeps its unsaved version.
- An unsaved path that the new head changed to the same content is no longer unsaved.
- If the two sides changed a `.md` or `.txt` file, it merges line by line. The version of the branch is the remote side, and the unsaved version is the local side. The result of a merge without conflicts stays unsaved.
- If the merge has a conflict, or the file is of a different type, the version of the branch stays at the path. The unsaved version becomes a conflict copy in the same folder, with the name of the user who changed it the most. The copy is also unsaved.
- An edit has priority over a deletion, in the two directions.

A force push, or a move of the repo to a different host, uses the same steps with the new head. The other rules in Rules for edge cases also apply.

**The plugin.**

- **Automatic sync** is a setting, which is on by default. The plugin syncs all the mounts of the vault in these conditions:
    - 2 seconds after the last change that the events of the vault report for a file outside live notes. The setting **Delay before the plugin sends changes** of the device can change this time (1 to 600 seconds).
    - One second after an event tells that the working copy changed (Events). While the event socket is not connected, the plugin examines the heads at intervals of 30 seconds with `GET /vaults/{id}/heads`. The answer contains the head of the working copy and the number of unsaved files for each mount. A mount that this device never synced counts as changed. A desktop window behind a different app continues to sync, although macOS reports it as hidden. On a phone, the app syncs only in the foreground.
    - At intervals of 5 minutes in all conditions, for `.obsidian/`. The events of the vault do not report its changes.
    - When the plugin starts, when a vault is selected or a repo is connected, and when the app or the network comes back.

    Only one sync runs at a time. A change during a sync starts a new sync after it, if the sync did not write that file. An automatic sync shows a notice only for a new message, for example a new conflict copy. The status bar shows the time of the last sync.
- **Save** is a command, and replaces Sync now in the ribbon. It syncs, saves each mount of the vault that has unsaved changes, and shows the result in a notice. A user can set Mod-S as its hotkey in the settings of Obsidian.
- **Sync now** stays as a command, for an immediate sync. When Automatic sync is off, only Sync now and Save start a sync.
- **Obsidian version.** The plugin must have Obsidian 1.13.0 or later (`minAppVersion`, increased from 1.5.0 on 2026-12-11). It uses these APIs and has no alternative code for them:
    - the keychain for its tokens (1.11.4) and `getLanguage()` (1.8.7)
    - `getSettingDefinitions()` for the settings tab, which the settings search of Obsidian indexes (1.13.0)
    - `ConfirmationModal` for confirmations, and `setDestructive()` for buttons that delete data or are difficult to undo (1.13.0)
    - `Setting.setErrorMessage()` for the error of a field below it (1.13.0)

    The version does not identify the JavaScript engine. The engine comes with the installer on desktop and with the WebView of the system on phones. Thus the fallback encoders stay (see Two encoders).
- **Language.** The plugin uses the language of Obsidian (`getLanguage()`): German for `de`, and English for all others (added on 2026-12-10). Its texts are keys in `packages/plugin/src/i18n/en.ts`. The type checker makes sure that `de.ts` has all the keys, and a test makes sure that each text has the same `{placeholders}`. The messages of the service are always in English, for example an error that the plugin shows or the `state_detail` of a repo.
- **Pause automatic sync**, for one hour or until the user resumes it. There are commands for this, and a click on the status bar opens a menu with the same items. The menu also contains Show unsaved changes, Sync now and Save. The pause is for a phone with a bad connection, or for a move of many files. It is for each device, in `data.json`. Sync now and Save still sync. The status bar shows when the pause ends. Live notes stay live.
- The status bar shows the number of unsaved files after the time of the last sync, for example `3 unsaved`. Obsidian mobile has no status bar. There, the notice of Save shows the number.

**Live notes** go into the working copy and are not committed directly. The service writes the text of a live document into the working copy 2 seconds after the last edit. While users type, it writes a maximum of 10 seconds apart. It also writes the text when the last editor leaves and when the service stops. Devices that sync get the text in some seconds. The number of bytes that each person typed goes into `work_changes`.

All the other parts of Live co-editing do not change. Where that section tells Git or the branch, read the working copy. The base of a document is its blob in the working copy. "Git moved meanwhile" also includes the change of a device to the same file that was synced into the working copy.

**Off the service's disk.** Unsaved changes are only on the disk of the service, and it is possible that its host has no backup. Thus the service pushes the working copy to the host of the repo as `refs/vault-colab/work`. It does this a maximum of 5 minutes after a change (`VAULT_COLAB_WORK_BACKUP_MS`), and when it stops. When it starts, it does this for each working copy that changed after its last backup.

- Each fetch also gets the copy on the host as `refs/vault-colab-host/work`. This shows if a backup is due.
- This is the only ref that the service pushes with force, because each working copy replaces the last one. It never pushes the branch with force.
- If a clone is lost, the service fetches it again together with this ref and uses the ref as the working copy. Thus, after a disk is lost, a maximum of 5 minutes of unsaved changes is lost.
- A new verify makes a new clone and moves the working copy of the old clone into it. After a new URL or a new branch, the clone stays and the repo is not verified. The unsaved changes stay in the clone until that verify. If the verify is not successful, the old clone also comes back.
- The probe push already uses a ref outside `refs/heads/`. The web pages of Git hosts do not list such refs. If a host rejects the ref, there is no copy of the working copy on the host, and `state_detail` tells this to the owners.

**Saved automatically.** The service saves changes that no user saved. The author and the co-authors are as above, and the message is `Anna: 4 files saved automatically via Vault Colab`. The owners set the time for each repo in **Manage this vault's repo** (`autosave` in `PATCH /repos/{id}`):

- `night`, the default: each night at 3:00 in the time zone of the service (that of the container, UTC if `TZ` is not set). `VAULT_COLAB_AUTOSAVE_HOUR` sets the hour for the full service, and `off` stops the save at night.
- `idle`: after `autosave_idle_minutes` without a change (10 minutes to one week, 2 hours by default). The newest `changed_at` in `work_changes` gives the time of the last change. After an error, the service tries again 15 minutes later.
- `off`: never. The changes wait until a user saves.

The service examines the repos each minute. Schema version 10 adds the two columns to `repos`.

**Workspace files** are on the ignore list by default (Rules for edge cases). With automatic sync, devices continuously replace each other's copy, and the two files are always unsaved.

**Data model.** The working copy and its copy on the host are refs in the clone, not columns. Schema version 6 adds the table `work_changes`: `repo_id`, `path` and `user_id`, which are together the primary key, and `bytes` and `changed_at`. A clone is no longer only a cache. It contains the working copy, and the ref on the host is the backup of that copy.

**What else changes.**

- Goals: "Sync runs when the user triggers it" becomes "Devices sync automatically, and a commit occurs when a user saves".
- Conflict handling: two devices rarely edit the same file between syncs, because there are only some seconds between their syncs.
- The rate limit of 60 commit requests in one minute counts changes requests and saves.
- The service rejects the disconnect of a repo with unsaved changes with `409 unsaved_changes`. The changes are in its clone, which a disconnect deletes. An owner must save first.
- If push access is lost, or there is no connection to a host, the sync continues. Saves answer `no_push` or `unreachable` until an owner corrects the problem.

### Reviewing before a save

This was decided on 2026-12-09 and built. It gives the functions stage, diff and revert of Git for the working copy, in Obsidian. **Save** is still one click and saves all the files. The review is an additional function.

- **The list.** **Show unsaved changes** is a command and an item in the menu of the status bar. It syncs and then lists the unsaved files of the vault for each mount. Each file shows if it was added, changed or deleted. It also shows the users who changed it after its last save (from `work_changes`, with the most bytes first), and when.
    - `GET /mounts/{id}/unsaved` gives the list, limited to the mount, as for `unsaved` of the tree. Thus a recipient sees the changes of the owner in the shared folder, because a save of the recipient commits them. A read-only share shows the files without checkboxes.
    - A rename is one entry, `renamed` with its `old_path`, if Git finds it by content (`git diff-tree -M`, a similarity of 50%) and the two paths are in the mount. If not, it is a deletion and a new file.
- **The diff of a file.** A click on a file shows its difference from the branch. Text (`.md`, `.txt`, `.canvas` and other text files in UTF-8) shows line by line, with three unchanged lines before and after each change. An image shows its two versions. All other files show their two sizes. The plugin calculates the diff. It reads the two blobs through the mount. The blob check also accepts the version on the branch of a file that is unsaved in the mount.
- **Save some files.** **Save selected** sends the selected files to `POST /mounts/{id}/save` as `paths`. The other files stay unsaved until a later save or the automatic save at night. The author and the co-authors come from the saved paths. A save or a revert of one path of a rename also includes the other path. Thus a commit never keeps a copy at the old path, and never deletes it before the new path is saved.
- **Revert.** **Revert selected…** changes the selected files in the working copy back to the version on the branch. Thus all the devices get the version on the branch at their next sync. An added file goes away, and a changed or deleted file comes back.
    - All the users who can save a file can also revert it: owners in the full repo, and `rw` recipients in their shared folder.
    - A confirmation shows the users whose changes are deleted, and tells that this cannot be undone. The service does not keep the reverted versions, and the next push replaces the backup ref on the host.
    - The paths are removed from `work_changes`. An open live note gets the text of the branch, as for all other changes of the working copy. It keeps edits that were typed after the revert. A revert counts as a commit request in the rate limit.
- **Revert all unsaved changes…** does the same for all the unsaved files of the vault, in each mount that the user can change, after one confirmation. It is for an error that went to all the devices before a user saw it. An example is a phone on which the contents of a folder were deleted. **Show unsaved changes** has **Select all** for the same function in the dialog.
- **A message.** Below the files is a field for the commit message. If it is empty, the service makes a message, as for all other saves. `POST /mounts/{id}/save` accepts it as `message`, and the co-authors go below it. **Save** also asks for a message if the setting **Ask for a message on Save** is on. It is off by default. Thus Mod-S is only one key combination.

**Not part of it:** a view in a side pane, a page on the service, and the compare view of the Git host for a pushed branch.

### Events

This was decided on 2026-12-08 and built. Devices sync when there is a change, and not at fixed intervals. A device keeps its changes until a pause of 2 seconds and then sends them in one changes request. That request changes the working copy of the repo, and the service tells all the applicable devices. Events contain no content, only the changed mounts and their new heads. The device then does a usual sync.

- **The socket.** `GET /events` is a WebSocket on the same port as the service, together with `/live`. The first message is `{"token": "<session token>"}`. The token is never in the URL. The service answers `{"event": "ready"}`. These limits apply:
    - The service closes a socket that does not authenticate in 10 seconds, with `4401`.
    - A message has a maximum of 4 KiB, and a user has a maximum of 20 event sockets.
    - One client address can have a maximum of 100 concurrent WebSockets, for `/events` and `/live` together, with and without a login. `VAULT_COLAB_TRUST_PROXY` applies, as for the login limit. Above this number, the answer to an upgrade is `429`.
    - The service sends a ping each 30 seconds and closes a socket that does not answer any more.
    - When a session ends or an account is disabled, the service closes its sockets with `4403`.
- **Which devices get an event.** A working copy changes because of the changes of a device, a save, a live note, or a change of the branch. The service then sends `{"event": "changed", "mounts": [{"id", "head"}]}` to each socket of a user who has a mount with a changed path. For an owner's root mount, this is each change. For a recipient's share mount, it is only a change in the shared folder. A save does not change files, and its event goes only to the owners. The access rules of the mount apply. After a share is revoked or an owner is removed, that user gets no more events.
- **Live notes** wait. Their writes cause an event a maximum of one time in 30 seconds for each repo, because the editors of the note see them live. A different change in the repo sends the waiting event immediately. If a live write makes a new file in the repo, its event also goes out immediately. The reason is that the other devices do not have the file.
- **On the device.** The plugin keeps the socket open while it is logged in. After a lost connection, it connects again after 2, 5, 15 and 30 seconds, and then at intervals of 60 seconds. When the app or the network comes back, it connects immediately.
    - If this device already has the head of the mount, the event has no effect. This occurs when the device's own changes come back. All other events start a sync one second later. Thus a group of events makes one sync.
    - While the socket is connected, the check at intervals of 30 seconds is off. When the socket connects again, one check finds the changes that had no event. The sync at intervals of 5 minutes stays, for `.obsidian/`.

**Decisions** (made on 2026-12-08)

- The working copy is on the service, not on the devices. Thus Git is not necessary on the devices, recipients never get the repo, and all the devices see the changes of the others immediately.
- Save includes the mounts of the vault that saves: the full repo for an owner, and the shared folder for a recipient.
- The service automatically saves changes that no user saved, each night. From 2026-12-09, the owners of each repo can also select a save after a time without changes, or no automatic save.

## Live co-editing

This is built. It was tested in Obsidian 1.15.1 on macOS. With plugin 0.7.0, it was used on iOS, Android and desktop at the same time, with three devices in one note (2026-12-12). The decisions are at the end of this section.

With live co-editing, two or more people can type in one note at the same time and see the cursors of the others. It is an addition to the sync above and does not change where data is stored. Git contains the authoritative data. The live state of a note is a cache, and the service commits it as all other changes.

**Pieces.**

- The text of the note is in a [Yjs](https://yjs.dev) document. This is a CRDT, which merges concurrent edits without a decision by a server.
- The plugin binds the document to the editor of Obsidian (CodeMirror 6) with `y-codemirror.next`.
- The plugin draws the cursors of the other people from Yjs *awareness* with its own code. The caret of `y-codemirror.next` contains the name of the person as text in the editor. When a phone keyboard changed the word at the cursor, the name went into the note. The caret of the plugin is an empty element, and its name and dot are CSS generated content. The plugin accepts the colors from other devices only as hex values.
- The service runs a [Hocuspocus](https://tiptap.dev/docs/hocuspocus) server for the documents at `/live`, a WebSocket on the same port as the service. Thus Caddy must only forward WebSockets.
- The node-server of Hono answers HTTP. The service gets the `upgrade` events of the server directly. `/live` goes to Hocuspocus through the Node adapter of `crossws`, which the Hocuspocus server also uses. `/events` goes to the events (Working copy and Save). All other paths get `404`. (`@hono/node-ws` must have node-server 1.x, and the Hocuspocus server must have its own port.)
- A WebSocket message has a maximum of 4 MiB. The service closes a socket that does not authenticate in 10 seconds.

**Which notes.** Markdown files (`.md`) in all mounts, while they are open in an editor and the device is online and logged in. Other files, and closed notes, sync only through **Sync now**, as before. For `.canvas` and other JSON, a structured document is necessary, and not text. This is possible later, but it is not planned.

**One document per file in the repo, not per mount.** The owner edits `Projects/Trip/Packing.md` through their root mount, and a recipient edits `Packing.md` through a share mount. The two must get the same document. The plugin asks for it with `POST /mounts/{id}/live {path}`. This applies the usual access rules and the path check, and answers an opaque document id. The id is an HMAC of the repo id and the repo path, with a key from the master key. Thus it is the same for all users with access, and gives a recipient no data about the repo or the path.

**Access over the WebSocket**, which is the Access rules for each connection:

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
- **Write:** the service writes the text of the document into the working copy (Working copy and Save), with the base as the expected sha (the debounced store of Hocuspocus).
    - This occurs 2 seconds after the last edit, a maximum of 10 seconds apart while users type, and when the last editor leaves. It also occurs for all the open documents when the service stops.
    - The number of bytes that each person typed, as bytes of their updates, goes into `work_changes`. Thus the save that commits the note has the user who typed the most as its author, and the others as co-authors.
    - If the text is the same as its base, the service writes nothing. After a different error, the service tries again after 30 seconds while the document is in memory.
- **Git moved meanwhile:** a device without the live note used **Sync now**, or a different Git client pushed. The commit then answers a conflict.
    - The service merges the base, the document and the new blob line by line. It applies the difference to the document as a separate edit, line by line. Thus unchanged text and its cursors stay in position. Where the two sides changed the same lines, the two versions stay, with the live version first. No typed text is lost.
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
    - The base is the last text that the device had in common with the document. It is in memory after a lost connection, and is stored for each file when a note is no longer live. If there is none, the base is the text of the file at the last Sync now, which clears the stored texts. The text of the device is one side, and the text of the document is the other side.
    - The difference between the text of the document and the merged text goes into the document as edits of this device, line by line. The editor then shows the merged text.
    - Where the two sides changed the same lines, all the lines of the two sides stay. A line that the two sides have is there one time. Thus a device that received some live edits before it went offline does not add them again.
    - The plugin never replaces the document with the file, or the file with the document. A changed note in a read-only share is not live, and Sync now keeps its text as a conflict copy.
- **Sync now and live notes:** while a note is live, the service commits it. **Sync now** does not change the file and the base of such a path, or renames that include it. This applies if the note is in the working copy or has a base on this device. The result is that a live note never becomes a conflict copy of itself, and is never committed two times.
    - If a live note is new on this device and is not in the working copy, it goes out as a usual new file. The live document writes only text that is different from that in the working copy. Without this rule, an empty new note goes to no other device until it is closed.
    - When the note is no longer live, the file contains the text of the service. Thus the next sync finds that it is the same as Git, and records the base without a commit.
    - A user can rename or delete a note immediately after they typed in it live. The old path then stays in the working copy with the live text. No sync on this device saw that text. But the plugin recorded it at the end of the live state (Offline edits). Thus the next sync knows that the file at the old path is from this device and not a later edit by a different user. It deletes the file there and does not pull it. If there is a different text, it is from a different user and has priority over the deletion.
    - A rename changes the path of the file in an editor without an editor update. Thus the plugin tells the editor bindings about each rename, and the live state with the old name ends immediately.
- **Undo:** in a live note, undo removes only the user's own edits, and not those of other people. The history of Obsidian also removes those of other people. Mod-Z and Mod-Shift-Z go to `UndoManager` of Yjs before the history of Obsidian gets them. Changes from other people do not go into that history. Thus the **Undo** command of Obsidian, for example in the toolbar of a phone, also removes only the user's own edits.
- **Presence and read-only shares:** the status bar shows a live note as `● Live with alice, bob`. It shows `read only` for a read-only share, and the editor then accepts no input. Obsidian mobile has no status bar. There, the header of the note gets an icon with people, and a tap on it shows the same text as a notice. The cursors and selections of other users show their username, in one color for each person, from Yjs awareness.
- **Reconnecting:** after sleep, a lost network or a phone app in the background, the plugin connects again and gets the changes. Edits from that time merge as above. If the app was in the background for more than 30 seconds, or the network comes back, the plugin closes its WebSocket. The reason is that the WebSocket can be lost and give no signal. All the editors then bind again immediately to a new document, and do not wait for their next retry.

**What a recipient can and can't see** has one more row: the usernames and the cursors of the other users in the same note, while they are in it. The service does not store data about presence.

**Decisions** (made on 2026-11-21)

- **Hocuspocus** serves the documents. The alternative was `y-websocket` with our own server code.
- **Commits after a pause:** 10 seconds after the last edit, a maximum of 60 seconds apart while users type, and when the last editor leaves.
- **One commit for each pause**. The author is the user who typed the most after the last commit, and the others are in `Co-authored-by:` trailers.
- **Presence:** cursors and selections with usernames, one color for each person, and the users who are in the note in its status.
- **All Markdown notes in all mounts** are live while they are open, also in the root mount. Thus the laptop and the phone of one person also edit live.
- **Desktop and mobile together:** live editing is released when it also operates on iOS and Android. It does from 2026-12-12.

## Federation between services (proposal)

This was proposed on 2026-12-08, and its open questions were decided on the same day (Decisions, below). It was built as [docs/federation-plan.md](federation-plan.md) tells, and released with plugin 0.3.1. Without federation, all the people in a share must have an account on the same service. With federation, each person can run their own service and share folders with users of other services. Marcel's repo is connected to his service, and Jenny's repo to hers. Each of them can share a folder with the other.

**The model: identity at home, content at the owner's service.** Each service is the only one that uses its repos, controls access to them and has their credentials. The home service of a user confirms their identity. The service that owns a repo controls the user's access to it.

Jenny logs in only at her own service. For a folder that Marcel shares with her, her devices get a session on Marcel's service through her service. Jenny does not see this. The devices sync, edit live and get events directly there. The two services never have the credentials of the other. Jenny also never gets the location of Marcel's repo.

**Example.**

1. Marcel and Jenny, as the admins of their services, make a peering.
2. Marcel shares `Projects/Trip` with `jenny@jennys-server`. His share dialog found this user in the directory of Jenny's service.
3. Jenny's service lists the offer, and she mounts it as `Trip` in one of her vaults.
4. Her devices get a session on Marcel's service and sync the folder there. Her edits go into the working copy of Marcel's repo. A save commits them with Jenny's author name and email, as for all recipients.

**Pieces.**

- **Service names.** Each service has a name that its admin sets, `VAULT_COLAB_SERVER_NAME`. It contains lower-case letters, digits, dots and dashes, for example `jennys-server` or `notes.example.org`. It is not a domain, and a domain is not necessary. Thus a peering is possible between two containers, or between a server and a laptop on one LAN. The address of a remote user is `username@server-name`. The users of the same service use only their username.
- **Peering.** An admin makes a peer invite on one service: its URL, its name, its public key and a code for one use. The other admin enters it. The two services exchange names and Ed25519 public keys. Each keeps a `peers` row with the URL, the name, the public key and the state.
    - A peering is rejected if the name of the peer is the name of the service or of an existing peer. The message shows the name. One admin must then first rename their service. The name of a service cannot change while it has peers, because it is part of the addresses.
    - The two sides can end a peering.
    - The URL can be plain HTTP, for a LAN or a test. The requests always have a signature. But with plain HTTP, content and session tokens go through that network without encryption. The invite page tells this.
- **Server-to-server requests** at `/federation/v1/…`. The sender signs the name of the receiver, the method, the path, a timestamp and the hash of the body with its Ed25519 key. The receiver compares the signature with the key that it stored for that peer. It rejects a request that is more than five minutes old.
    - The name of the receiver prevents an attack by a hostile peer. Without it, the peer can send a received request to a third service as a request of the first sender. An example is a request that ends a peering (2026-12-12). Services from before and after this change reject the requests of each other.
    - The service reads an answer from a peer up to 4 MiB.
    - A peer acts only for its own users. A request for `jenny` applies only to the remote user `jenny@jennys-server`.
- **Directory.** Each service answers `GET /federation/v1/users` to its peers with the username, the author name and the author email of all its active users. The federation of Nextcloud does the same. The share dialog suggests `name@server-name` from this list. A service keeps the remote users with whom it shares in `remote_users` (peer, username, author name and email, updated from the directory). They are for commit authors, the list of shares and the admin page.
- **Shares to remote users.** The recipient of a share is a local user or a remote user. An offer goes to the service of the recipient (`POST /federation/v1/offers`), which lists it with her other offered shares. When she mounts it, her service stores a mount of the type `remote` in her vault: the peer, the share id at the owning service and the folder name. Her service tells the owning service, and the share becomes `active`. The stop of a share, the leave of a share and a change to read-only use the same method, and apply to open connections immediately.
- **Sessions for remote users.** The plugin asks its home service for an assertion for a peer (`POST /peers/{id}/assertion`). This is a token that is valid for one minute. The home service signs it, and it contains the user and that peer. The plugin sends it to the owning service (`POST /federation/v1/session`). That service examines the signature, the audience and the expiry time. It answers a session that is limited to the share mounts of that remote user. These sessions show in the admin page of the owner. They end with the share, with the peering, or when the home service tells that the account is disabled.
- **The plugin** keeps a session for each service. `GET /me` at the home service lists a remote mount with the URL of the owning service and the id of the mount there. The sync, the live notes and the events of that mount go to that service. There is one live WebSocket and one event socket for each service. When its session there is missing or ended, the plugin asks for a new assertion. Thus the user never logs in there. Cursors show `jenny@jennys-server`.
- **What does not change.** On the owning service, a remote user is a usual recipient and uses the same endpoints: access rules, path checks, the working copy, Save, conflict handling, live editing and events. The recipient's own service never sees the shared content.

**Reachability.** The services must have a connection to each other. The devices of a recipient must have a connection to the owning service. The two use the URL of the peering. This can be a public name, a LAN address, or one network between households, for example a WireGuard or Tailscale mesh. This is part of each deployment, and not of the design. Tests and development use two services in one process, two containers, or two machines, for example two servers, or a server and a laptop.

**Trust.**

- A peer confirms the identity of its own users. A hostile peer can act as each of them. Thus it has access to all the folders that are shared with them, but to no other folder, repo URL or credential.
- The directory gives usernames and author identities to all the peers. Author emails are noreply addresses by default. Thus a real address goes out only if a user set one.
- The end of a peering revokes all the shares with its users and ends their sessions immediately.

**The alternative: the home service relays.** Jenny's devices connect only to her service. Her service then forwards all the mount requests, the live documents and the events to Marcel's service for her. The devices then only use their own service. But this has disadvantages. Her service sees and forwards all the shared content. A relay of Yjs documents and events between two Hocuspocus servers is much more code. Each request also goes through one more server. For the user, there is no difference, because she logs in at her home service in the two alternatives. Thus a relay is still possible later, if devices frequently have no connection to an owning service.

**Effort.** This is more work than live co-editing. It includes service names, the peering and signed requests, the directory and remote users, and shares and mounts across services. It also includes remote sessions and the plugin with more than one service. Tests with two services in one process and a dev setup with two services are also part of it.

**Decisions** (made on 2026-12-08)

- A user logs in only at their own service. The internal operation of the devices is not important for the user. Thus the devices get sessions at the owning service, and no service relays the content of a different one.
- Peers get the list of all the users of a service, as in the federation of Nextcloud.
- A service has a name that its admin sets, and not a domain. Thus a peering is possible on a LAN and in tests. A name that is already in use is rejected at the peering.
- Each deployment controls how services and devices connect to each other.

## Git LFS per repo (proposal)

This was decided on 2026-12-11 and is not built. If a vault contains large pictures, PDFs, audio or video, its repo can keep them in Git LFS. Thus the repo stays small, and the file limits of its host (100 MB on GitHub) do not apply. Other repos keep usual Git.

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
- **Pointers stay on the service.** A table `lfs_blobs` connects the sha of each pointer blob to the sha, the size and the LFS oid of its content. All the tree, diff and blob answers show a pointer entry as its content: the sha and the size of the content, and the bytes of the object for a blob read. The expected shas in the changes of a device have the same form. The service hashes the change of a device to an LFS path, stores it as an object, and puts its pointer in the tree. Schema version 16 adds the table.
- **Never a pointer without its object.** Before each push, the service uploads all the objects of the new pointers in the pushed commit. This applies to the branch at a save and to the backup ref of the working copy. If an upload is not successful, the service pushes nothing, and the save shows the message of the host. If a different Git client did not upload an object, the service cannot fetch it. Devices do not get that file, and the state detail of the repo gives its name.
- **The service uses the LFS batch API directly**, with `fetch` and the basic transfer, and not through the `git-lfs` binary. There are three reasons:
    - The token goes only to the host of the repo. A batch answer can point to a storage host, and `http.extraHeader` sends the token there.
    - All the URLs in a batch answer go through the check of private addresses, without redirects.
    - Objects stream to the disk and from it.
- **Endpoints.** With HTTPS, the endpoint is the repo URL with `.git/info/lfs` at the end (or only `/info/lfs` if the URL already ends in `.git`), with the token of the repo. With SSH, `ssh <host> git-lfs-authenticate <path> upload|download` with the deploy key answers the endpoint and its header. GitHub, GitLab, Gitea and Forgejo have the two methods. A `.lfsconfig` with a different LFS server is not supported. If there is one, the service does not set LFS to on.
- **Size.** The size of the clone and its size alert include the LFS objects. The owner must monitor the limits of the host for LFS storage and bandwidth. The service downloads each object only one time.

**The maximum file size stays.** `VAULT_COLAB_MAX_FILE_MB` also applies to LFS files. From 2026-12-11, the memory of the service does not increase with the size of a file ([Large files](#large-files)). Thus a larger maximum for LFS repos depends on the devices and on the LFS limits of the host. The devices have a file fully in memory while they send it.

**API.** `PATCH /repos/{id}` accepts `lfs_types`: a list of extensions, or `null` to set LFS to off. `RepoInfo` gets `lfs`. It is `null` when LFS is off. If not, it contains the types, the other LFS patterns, and the number of files in LFS and their size. The list of repos in the admin page shows the same data.

**Testing.** The tests use Gitea with its LFS server on. The smart HTTP server of Git has no LFS. Thus the HTTPS tests add a small LFS server. Before a release, test GitHub on a temporary repo, with a deploy key and with a fine-grained token.

## Development and testing

There are four types of tests for the proof of concept. All of them run on one machine and without a Git host:

- **Unit and API tests** (`npm test`) run the service in the same process, against bare repos in a temporary folder. The sync engine of the plugin runs against the same service, with the files of the vault in memory or on the disk. Thus the tests include all the parts from end to end, but not the Obsidian shell.
- **Two encoders:** the plugin encodes file content as base64 and hashes as hex with `toBase64()` and `toHex()` of `Uint8Array`. Chrome, Safari and Android WebView of Obsidian 1.15 have these methods. Without them, the plugin uses its own fallback code.
    - `npm test` runs the tests of the plugin and the shared package two times: without the methods and with them.
    - Node 24 has the methods only with `--js-base-64`. Its incomplete V8 version encodes a subarray from the start of its buffer and gives incorrect hex digits. Thus that run replaces them with functions on `Buffer`.
    - In Obsidian 1.15.1 on macOS (Chrome 150), the native methods give the same output as the fallback, also for subarrays. They encode 25 MiB in 3 ms, and the fallback takes 320 ms.
    - The sync and the upload of a file larger than 15 MiB are also successful in the WebView of Safari and Android. This was tested on devices with plugin 0.7.0 (2026-12-12).
- **The container** (`npm run docker:smoke`) builds the image and runs one commit through `git` in it.
- **Obsidian** (`npm run dev:server`, `npm run dev:setup`, and the test procedure in the README) runs the service from source with its data in `dev/`. It prepares two vaults, Alice and Bob, with the plugin installed.

**Walkthrough results.** On 2026-11-21, all thirteen steps were successful in Obsidian 1.15.1 on macOS. The steps of the manual setup (an account from an invite, the connection of a local repo) and the move of a repo with a different history were also successful. The developer tools of Obsidian controlled the test. Obsidian had its own profile. Native menus were off in the test vaults, because the test must read the folder menu.

The test also confirmed these functions of the adapter, which the file layer uses:

- `adapter.list('/')` gives vault paths and includes folders with a dot.
- `stat().mtime` stays the same for a file without changes. Thus a second **Sync now** without edits pushes and pulls nothing.
- A note that is open in an editor shows a pulled change immediately.

Obsidian reports the renames of the files in a folder before the rename of the folder. The rename records of the plugin include this condition.

**Local repos.** For a test, Git hosts without a setup are necessary. Thus the service can use a local bare repo as a remote: `POST /repos` with `auth_kind` `none` and a path on the host of the service as `url`, without a credential. The service accepts this only with `VAULT_COLAB_ALLOW_LOCAL_REMOTES=1`, which `npm run dev:server` and the tests set. The plugin offers it in **Connect this vault's repo** as *Local path, no credential (only for tests)*.

WARNING: Never set `VAULT_COLAB_ALLOW_LOCAL_REMOTES` in production. With it, all users can read all paths on the host as a repo.

**Where shares are managed** (2026-12-12). The settings of the plugin list the shares. The command **Manage shares** opens the settings there.

- **Shared by you** has one row for each folder and person, with their access and **Stop sharing**.
- **Shared with you** shows the folder of each share in this vault, **Add to this vault** if there is none, and **Leave**.
- The menu of a folder depends on its share status (`folderSharing` in `shares.ts`). The first item is **Share folder…**. For a folder that the user shares, it is **Manage sharing…**, the same dialog with all the recipients above the field for one more person. This menu also has **Stop sharing…** for all of them. For a folder that is shared with the user, it is **Leave folder shared by …**. The plugin asks before it stops or leaves a share.
- The dialog suggests the users of this service (`GET /users`) and of its peers (`GET /peers/users`). It opens before these answers come. It shows the reason for a rejected share at the field.
- In the file explorer, a folder that the user shares and a folder that is shared with them each have an icon. Obsidian has no API for the rows of the explorer. Thus `folder-marks.ts` writes style rules that match a row by its `data-path`. If Obsidian renames that attribute or the class of the row, only the icons go away.

**Code layout of the service.** The folders and files have these functions:

- `app.ts` only connects the parts. It contains the middleware for all requests, in sequence: the access log, the cache headers, the body limits, the session, and `adminOnly` on `/admin/*`. It also contains the route modules. The public modules are before the session, and the others are after it.
- `routes/` contains one module for each area: accounts, admin accounts, admin service, admin vaults, peers, vaults, repos, shares, mounts, live. Each module gets one `Deps` object (`http/context.ts`) and changes a request into a call and an answer. `http/schemas.ts` contains the request bodies.
- `domain/` contains the rules:
    - `mounts.ts`: the access rules and the contents of a mount
    - `changes.ts`: the changes of a device
    - `vaults.ts`: vaults and their repo
    - `accounts.ts`: accounts, their invites, logins and setup links
    - `shares.ts`: shares, also those of a peer, and how they are offered, changed, added and ended
    - other modules: ownership, repo credentials and live documents

  Each action in `accounts.ts` and `shares.ts` is one function and writes one entry to the audit log. A rejected action writes none (`test/audit.test.ts`).
- `store/` contains all the queries, with one module for each table (`users.ts`, `sessions.ts`, `vaults.ts`, `mounts.ts`, `shares.ts`, `repos.ts` and others). The live tables are in `live.ts`, the audit log is in `audit.ts`, and all the row types are in `rows.ts`. Outside this folder, only the migrations in `db.ts` contain SQL. Thus each query is there only one time. A store function runs one statement, or some statements that belong together. An example is the deletion of a user and all the rows that refer to them.
- `repos.ts` contains `RepoManager`, which owns the clones and their lock. `work-backups.ts` makes the backups of the working copies on the host, and gets access to a clone only through the lock of the manager. `autosave.ts` does the automatic saves, and `main.ts` runs it each minute. `uploads.ts` writes the raw uploads of a device to the disk and into a clone, and records for one hour who uploaded each file.
- `admin/` is the admin page, in TypeScript with Preact (decided on 2026-12-11):
    - `index.html` is an empty page, `admin.css` contains the styles, and `main.tsx` draws `app.tsx` into the body.
    - `app.tsx` does the login and the logout, and contains the sidebar. It loads the answers of the service for the pages, again after each action.
    - `pages/` contains one component for each page: status, activity, accounts, invites, sessions, vaults, repos, shares, peers, password.
    - `ui.tsx` contains the setting rows, groups, forms, dropdowns, toggles and panels, and the button that asks before its action.
    - `setup.tsx` contains the setup link with its QR code and the welcome sheet. `api.ts` contains the requests.
    - The page imports `@vault-colab/shared` for `parseSetupLink` and for the types of the answers. The routes that send the answers also use these types. The type of each request body comes from the schema of the service in `http/schemas.ts`.
    - The icons come from `lucide-preact`, each from its own module through `icons.ts`. The index of the package exports all its 2000 icons. With the index, esbuild parses them at each start and uses 200 MiB of the 256 MiB of the container.
- `admin-page.ts` bundles the page with esbuild into one script when the service starts, in approximately 10 ms. Thus there is no build step. If the page does not compile, the service stops. The service gives out the page, the style and the script, and never the source files. After the bundle is made, the code stops esbuild. If not, `buildSync` keeps a worker thread and the esbuild process, which use more than 100 MiB while the service runs.
- `git/`, `federation/`, the live server and the event server did not change.

**Tests of the service.** `npm run typecheck` examines the folder `admin/` with its own `tsconfig.json`. `test/admin-page.test.ts` runs the bundle in jsdom against a service. It includes the login, all the pages, an account and its setup link, an ended session, a repo and a vault, and an invite. A different test calls all the routes below `/admin` and on `/invites`, and makes sure that they reject a user who is not an admin.

The tests start their services from one fixture, `test/service.ts`. Each `describe` block (`useService`) or test (`startService`) has its own service, with its users registered and logged in. The service runs in the same process. With `serve`, it runs on a port with live editing and events, as in `main.ts`. The federation tests start two of these services and make a peering between them. Each block makes the vaults and shares that it uses. Thus it can run alone and does not depend on a different block.

**Code layout of the plugin.**

- `main.ts` only registers and connects the parts. It loads the settings (`settings.ts`) and makes the parts in `obsidian/` in the sequence of their dependencies. It registers the commands, the vault and workspace events, the editor extension, the setup link handler and the settings tab.
- `obsidian/core.ts` contains the data that all the parts share: the settings, the home client, the services of the mounts, `/me` with its vault, and the session. The parts that use the session get a message when it ends.
- The parts are:
    - `account.ts`, `repo.ts` and `sharing.ts`: the commands of each area
    - `syncing.ts`: the sync of the vault and its messages
    - `saving.ts`: Save, the list of unsaved files and Revert all
    - `status-bar.ts`: the status bar and the pause of automatic sync
    - `live.ts`, `events.ts`, `folder-marks.ts` and `settings-tab.ts`

  Each part gets the core and only the other parts that it calls. `obsidian/modals/` contains one file for each dialog.
- Texts and decisions that do not use Obsidian are functions with tests:
    - `sync/report.ts`: the sync report, and the texts for a pause and for lost push access
    - `status.ts`: the line in the status bar
    - `alerts.ts`: the alerts for the size and the history
    - `review.ts`: the confirmation of a revert
    - `shares.ts`: the share status of a folder, the effect of a rename, and the recipients that the share dialog suggests
    - `folder-marks.ts`: the marks in the file explorer
    - `repos.ts`: the managed repo and its automatic saves
    - `live/user.ts`: the colors of the live cursors
- The engines in `sync/` and `live/`, the client and the services did not change.

**Dialogs on every screen.** The dialogs and the settings tab are rows of `Setting` in Obsidian. `styles.css` contains the additional rules for them, with the class `vault-colab` as their scope (`SCOPE` in `modals/form.ts`).

- Rows are directly in the dialog, and never in their own box. Obsidian removes the padding from the first row and the last row of a box. Rows that show and hide change one by one.
- A row with a text area, a URL or three controls is `stacked`. Its controls go below its text at all widths.
- Headings use `setHeading()`.
- On a phone, controls share a line if they fit, and wrap if they do not. The test for this is German at a width of 320 px, because the German texts are longer.

**Upgrades** (decided on 2026-12-10). A service and a plugin can upgrade from all lower versions, if the step includes a maximum of one new major version. For example, these steps are possible: 0.2 to 0.3 or to 0.6.2, 1.1 to 2.0, and 1.4 to 2.3.1. A step from 1.1 to 3.2 is not necessarily possible. This rule includes the database migrations and the state of the plugin (`data.json` and its state folder). A migration can be removed when it is two major versions old. The plugin and the service are released together. In 0.x, there is no guarantee that an older plugin operates with a newer service, or a newer plugin with an older service. Thus the protocol has no compatibility fields for them.

## Milestones and effort

Milestones 1 to 5 are the proof of concept, with approximately 5 to 6 weekends of work. Conflict handling and the rules for edge cases add 1 to 2 weekends. The estimates are for a person with experience in TypeScript and in the plugin API of Obsidian.

1. **Git spike** (1 evening): a script that makes a commit on a bare clone through a temporary index, with a separate author and committer. It pushes with a deploy key, and continues correctly after a rejected push. Run it against a temporary local Gitea container and one other host.
2. **Accounts** (1 weekend): invites, registration, login, sessions, and the admin page.
3. **Repos, vaults and root mounts** (1 to 2 weekends): the connection of a repo, co-owners, key generation, encrypted credentials, and the probe push. This also includes vaults, the clone cache with a lock for each repo, and `tree`, `blob` and `commit` with path checks.
4. **Plugin sync, root mount** (1 to 2 weekends): the login, the selection of the vault, and the adapter scan with a hash cache (with `.obsidian/`). This also includes the classification table, pull, push, retry, the base storage, **Sync now**, and the status bar.
5. **Shares** (1 weekend): the share endpoints, **Share folder…** in the file menu, the mount into a selected vault, and a root sync without the share mounts.
6. **Conflicts and edge cases** (1 to 2 weekends): the diff3 merge, conflict copies, workspace files, renames, and the removal of a revoked share. This also includes letter case and Unicode, lost push access, and the size alert.
7. **Deployment:** the `vault_colab` role, the Caddy site, the DNS record and the backup paths.

After milestone 5, two people with repos on different hosts can test one shared folder.

## Open questions

- [x] Git LFS, which owners can select for each repo: the service keeps the objects in its clones and uses the batch API directly, with GitHub, GitLab, Gitea and Forgejo (decided on 2026-12-11, [Git LFS per repo](#git-lfs-per-repo-proposal)).
