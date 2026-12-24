# Accounts, vaults and repos

A user must have an invite to make an account. The service does not depend on one Git host. Each user makes vaults, and connects repos when they give the service push access to them.

## Accounts

- **Invites:** the admin makes invites for one use. They expire after 7 days. The user of an invite makes the account with a username, a password, an author name and an author email. The deployment makes the first admin, with a password from the secrets of the deployment.
- **Setup links:** the admin can also make the account, in the admin page. The admin enters the username, the author name and email, the admin role, and if necessary a first vault. This account has no password.
  - The admin gets a setup link: `obsidian://vault-collab-setup?service=<service URL>&code=<code>`. The page shows it one time, with its QR code and a welcome sheet to print.
  - The code is 24 random bytes, stored as SHA-256. It is valid for one use and expires after 7 days, the same as an invite.
  - The plugin registers the `vault-collab-setup` link. A user opens the link, or scans the QR code on a phone. The plugin then exchanges the code at `POST /setup` for a session of that device. If the link contains a vault, the device uses that vault and does not ask. If the link does not open Obsidian, the user pastes it in **Log in**, under *I have a setup link*.
  - The link logs the device in for an account with a password and for one without.
  - The QR code comes from the service (`qrcode-generator`), and the page draws it as SVG. The login of the admin page also accepts a setup link.
- **Setup links for more devices**. Each additional device gets its own setup link. It comes from **Add a device** in the plugin, or from **Manage** of the account in the admin page.
  - **Add a device** is a command, and a button in the Devices row of the settings. It shows the link as a QR code. The user scans it with the camera of a phone or tablet that has Obsidian and the plugin.
  - The link contains the vault that this device syncs. It is valid for 15 minutes, because the second device is near.
  - A new link revokes the user's earlier links that are not used. Thus only the last code is valid. The links from the admin stay valid.
  - **Reset login** in the admin page ends all the sessions of the account, here and at peers. It deletes the password, revokes the open setup links, and shows a new link.
- **Passwords** are stored as Argon2id hashes. An account without a password has an empty hash, which never verifies.
- **Login:** the command **Log in** asks for the service URL, the username and the password. It calls `POST /login` with a device name.
  - The service returns a session token. It is 32 random bytes, stored as SHA-256. It expires 90 days after its last use.
  - The plugin keeps the token in the keychain of Obsidian (`app.secretStorage`), for each vault and device. The token is encrypted if the system has that function. It is never in `data.json`. The plugin sends `Authorization: Bearer <token>` on each call.
  - The command **Logged-in devices** lists the sessions of the user and can end one, for a lost device. The sessions at peers then also end ([Federation](federation.md)). Each login removes expired sessions.
  - A new login on a device, with a password or a setup link, ends the session that it replaces and its sessions at peers. Thus a token that the device no longer has does not stay valid.
  - If the session of a device was ended, the next sync shows this. It does not tell that there is no connection to the service.
- **Author identity:** the name and the email go into each commit of the user, in all repos. The default email is `<username>@users.noreply.<service host>`. Thus a real address shows in the history of other users only if the user sets one.

## Admin page

The admin page is at `/admin`. It is a web page that does not use Obsidian. Its layout is the same as the settings window of Obsidian in the default theme, dark or light as set in the system. It has a sidebar of pages with Lucide icons, and a search that filters the rows of the page. Messages show as notices at the top right. The page has these functions:

- **Accounts.** The admin makes accounts with setup links, makes and revokes invites and setup links, resets a login, disables and enables accounts, and ends sessions. The page also shows users, vaults, repos and shares.
- **Vaults.** The admin sets up users without access to their Obsidian. They make, rename and delete a user's vault (only an empty one), and set or clear its repo.
- **Repos.** The admin connects a repo as all users do, through the same endpoints, and is thus its owner. They can copy the deploy key, verify, move, change the key, add and remove owners, and disconnect. The page shows repos that the admin does not own, but never changes them.
- **The repo of a user's vault.** The admin must own the repo. The user becomes a co-owner, and the page explains this as the plugin does. After that, the admin can leave the repo.
- **Shares.** Only the owners share folders, in the plugin.
- **Manage, for an account.** The admin can change the author name, the email and the admin role. The username never changes, because peers use it to identify the account. Admins cannot remove their own role. Thus the service always has an admin.
- **Deletion of an account.** The account must be disabled, and an admin cannot delete their own account. The service rejects the deletion while the account is the only owner of a repo. It also rejects it while the account has open shares that it offered, or folders from users of peers. The deletion includes the vaults of the account, its ownerships and the shares to it. Activity keeps its name. An invite that it used stays used.
- **Invites.** An invite can have a label, for example "for Anna". It is always valid for 7 days. The plugin can also make invites.
- **Password.** The admin changes their own password in the page. An account without a password sets its first one without a current password.
- **Status.** This page shows how the service runs: the schema version, Node, the start time, the memory, the open live notes and sockets, and the event sockets. The memory is that of the process, and that of the container against its cgroup limit. The page also shows the age and the size of the last database snapshot, and the hour of the automatic save at night.
- **The condition of each repo.** The repos table shows the unsaved files, the last fetch, the automatic save setting, and the last error of an automatic save.
- **Plugin versions.** The plugin sends its version in the header `x-vault-collab-version` on each request. The sessions table shows it for each device. Thus the admin sees a device with an old plugin before a deployment that must have a newer one.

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

## Vaults

- After a login in an Obsidian vault, the plugin asks which of the user's vaults this is, or makes a new one. `data.json` contains the selection. Thus the user of a device makes this selection one time for each Obsidian vault.
- **An Obsidian vault always syncs the same vault**. There are two reasons:
  - If a different vault syncs into the same folder, all the notes of the first vault go to it. This includes the folders that other users share.
  - If the user changes back to an earlier vault, its notes are possibly not in the folder. The device still has the base of that vault. Thus the sync deletes the notes on all devices.

  Thus the first sync records the vault in `data.json` (`syncedVault`, `synced-vault.ts`). While that vault exists, the device accepts no other vault. **Choose** is not in the settings. A setup link for a different vault of the same user logs in but keeps this vault. A login to a different account or service is rejected before it replaces the session. To use a different vault, the user creates a new Obsidian vault.
- **The identity of a service** is its public key (`GET /federation/v1/about`), not its address. Thus a service can move to a different address. A new service at the old address counts as a different service, because its ids start again and can be the same.
- **After the vault is deleted at the service,** its user can select a different one. The device first deletes all of `state/`, the recorded renames and the live bases. Its files then go to the new vault, as on each first sync.
- After a rejected or unsuccessful login, the session of the device does not change. The login uses a separate client until it is successful.
- A vault without a root repo is permitted. Its own files stay on the device, and only its share mounts sync.

## Connecting a repo

1. In the settings of the plugin, the user enters the clone URL and the branch. If necessary, they also select a vault that uses the repo as its root. The user becomes the first owner of the repo.
2. **SSH (recommended):** the service makes an Ed25519 key pair for this repo and shows the public key. The owner adds it on their host as a deploy key with write access. Gitea, Forgejo, GitLab and GitHub all have deploy keys. On an SSH server, it is an entry in `authorized_keys`.
3. **HTTPS (alternative):** the owner enters a username and a token. The service can do all that the token permits. Thus the plugin asks for a token that is limited to this repo.
4. The service clones the repo and records the SSH key of the host. To make sure that there is write access, it pushes a probe ref `refs/vault-collab/probe` and deletes it again.
5. An empty repo is permitted. The first sync from a vault that uses it as its root becomes the `Initial import` commit.
6. If the repo has a `.gitignore` at its root, the plugin offers to put its patterns on the [ignore list of the repo](sync.md#rules-for-edge-cases), before the first upload. No code reads the file later. Without this step, the plugin uploads the files that Git ignored, for example `data.json` files with API keys.
    - The answer to the verify contains the file. `gitignorePatterns` in the shared package selects the patterns. The dialog shows them as text that the user can change, together with the lines that the ignore list cannot have: exceptions (`!`), sets of characters (`[a-z]`), escapes, and a pattern that ignores all files, for example `*`.
    - If the user closes the dialog, the patterns apply. An owner can change the list later, but an API key in the history of Git stays there.
    - The plugin does not read a `.gitignore` in a subfolder.

**Co-owners.** An owner can add a different user as an owner by username. Co-owners can use the repo as a vault root, share its folders and manage its credential. Their commits contain their own names. All owners have the same rights. Each of them can remove each other, also the owner who connected the repo.

The folder `.obsidian/plugins/` syncs as all other folders. Thus an owner can change the plugin code that Obsidian runs on the devices of all other owners. All persons with push access on the host can also do this. The plugin tells this and asks before it adds an owner.

An owner can change the URL, change the key, or disconnect the repo at all times. They use **Manage this vault's repo** in the plugin, which is also in its settings. There, they can also set the size alert step, and add or remove owners. Before a disconnect, all the shares of the repo must be stopped. Thus the next sync of the recipients removes the folders correctly. If the owner removes the deploy key on the host, the service no longer has access.

## Sharing a folder

The settings of the plugin list the shares. The command **Manage shares** opens the settings there.

- **Shared by you** has one row for each folder and person, with their access and **Stop sharing**.
- **Shared with you** shows the folder of each share in this vault, **Add to this vault** if there is none, and **Leave**.
- The menu of a folder depends on its share status (`folderSharing` in `shares.ts`). The first item is **Share folder…**. For a folder that the user shares, it is **Manage sharing…**, the same dialog with all the recipients above the field for one more person. This menu also has **Stop sharing…** for all of them. For a folder that is shared with the user, it is **Leave folder shared by …**. The plugin asks before it stops or leaves a share.
- The dialog suggests the users of this service (`GET /users`) and of its peers (`GET /peers/users`). It opens before these answers come. It shows the reason for a rejected share at the field.
- In the file explorer, a folder that the user shares and a folder that is shared with them each have an icon. Obsidian has no API for the rows of the explorer. Thus `folder-marks.ts` writes style rules that match a row by its `data-path`. If Obsidian renames that attribute or the class of the row, only the icons go away.
