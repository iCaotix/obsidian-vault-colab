# Obsidian Vault Collab: vault sharing on any Git host

This document is the entry point of the design. It contains the goals, the terms and the
architecture. Each part has its own document:

| Document | Contents |
| --- | --- |
| [accounts.md](design/accounts.md) | Accounts, setup links, the admin page, vaults, repos and their owners, shared folders |
| [data-model.md](design/data-model.md) | The tables, the clones, and the state of the plugin on a device |
| [api.md](design/api.md) | The endpoints, how the service commits, and when it fetches |
| [large-files.md](design/large-files.md) | Uploads and downloads in pieces |
| [sync.md](design/sync.md) | The sync algorithm, conflicts, and the rules for edge cases |
| [gitignore.md](design/gitignore.md) | The `.gitignore` files of a repo |
| [working-copy.md](design/working-copy.md) | Automatic sync, Save, the review before a save, and events |
| [history.md](design/history.md) | The history of a file, restore, and the undo of a save, for owners |
| [live-editing.md](design/live-editing.md) | More than one person in one note |
| [federation.md](design/federation.md) | Shares between services |
| [web-pages.md](design/web-pages.md) | A note or a folder as an encrypted web page for persons without an account |
| [git-lfs.md](design/git-lfs.md) | Git LFS for each repo: pointers on the service, objects on the host |
| [security.md](design/security.md) | Access rules, credentials, limits, and the public internet |
| [deployment.md](design/deployment.md) | The container, backups and monitoring |
| [decided-against.md](design/decided-against.md) | The functions that are decided against, with the reasons |
| [development.md](design/development.md) | The packages, the commands, the tests, the code layout and upgrades |

## Summary

Obsidian Vault Collab keeps Obsidian vaults in Git repos. The owners select the host, for example Gitea, GitLab, GitHub or an SSH server. Users can share single folders with each other. The service must only have push access to each repo. One of the owners of the repo gives this access.

A recipient mounts a shared folder as a top-level folder in one of their vaults. They can read, edit, create and delete files in it. The service pushes their changes with the credential of the repo, with the recipient as the author. Only people with access to the repo on its host see that history.

The system has three parts:

- the Vault Collab service, where a user must have an invite to get an account
- the Vault Collab plugin, which syncs automatically and has a **Save** command
- the Git hosts that the users already have

The ID of the plugin is `vault-collab`. The rules for Obsidian community plugins do not permit "obsidian" in a plugin ID.

### Principles

- The users own their content. Git keeps it, with its full history and in its usual format.
- The service owns the accounts, the shares and the access. It keeps as little content as possible, and can run on a different server than Git.
- All Git hosts are possible. The credential never goes to a recipient, and the service never pushes the branch with force.
- A save is a decision of the user. The service saves automatically only the changes that no user saved ([Working copy and Save](design/working-copy.md)).
- A conflict never loses text.
- Our own code examines the paths, there are only a small number of dependencies, and the sync engine does not use Obsidian ([Development](design/development.md)).

### Goals

- All the files in a vault sync, also `.obsidian/` with its settings, themes and plugins. The exceptions are the files that an ignore list or a [`.gitignore`](design/gitignore.md) names.
- A user can have more than one vault, and a repo can have more than one owner.
- The root of a vault is in a Git repo, on a host that uses Git through SSH or HTTPS. The service must only have push access to it.
- An owner can share a folder at all depths. The recipient mounts it at the top level of one of their vaults, with a name that they select.
- The edits of a recipient are committed with the recipient as the author, and pushed with the credential of the repo.
- Recipients never get access to the owner's repo, its address or its history.
- The system operates on desktop and mobile without Git on the device.
- Devices sync automatically, and a commit occurs when a user saves ([Working copy and Save](design/working-copy.md)).
- Owners get a warning when the size of a repo passes a limit.

### Non-goals

- Access to the history for recipients.
- A share of a shared folder, a share in a share, or a share of one file.
- A sync while Obsidian is closed.
- A login through an external identity provider, for example OIDC.
- Signed commits.
- Functions for one host: no host APIs, webhooks or pull requests. Git LFS is the only exception. Owners can select it for each repo ([Git LFS per repo](design/git-lfs.md)).
- End-to-end encryption. The person who runs the service can read all the connected vaults. Repos that hide the notes from this person were considered and dropped ([Sealed repos](design/decided-against.md#sealed-repos)).

[decided-against.md](design/decided-against.md) contains the smaller functions that are decided against.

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

The plugin never connects to a Git host. It calls the Vault Collab service. The service makes sure that the user has access, uses its own clone of each vault repo, and pushes with the credential of that repo.

```mermaid
flowchart LR
  M["Marcel, owner<br/>Root mount at the vault root<br/>Shares Projects/Trip/"] -->|HTTPS| S
  A["Anna, recipient<br/>Root mount + mount Trip/<br/>Edits Trip/ in place"] -->|HTTPS| S
  S["Vault Collab service<br/>Accounts and shares<br/>Examines each path<br/>Pushes as the owner,<br/>author = user who edits"]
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
- **The Vault Collab service** (TypeScript on Node.js) contains accounts, invites, vaults, shares and repo credentials. It keeps a full bare clone of each connected repo, examines each path, and makes each commit with `git`. It shares the hash code and the path code with the plugin.
- **The Vault Collab plugin** (TypeScript) scans the vault through the file-system adapter of Obsidian. Thus the scan includes hidden folders, for example `.obsidian/`. The plugin runs the three-way sync and writes conflict copies. It adds these commands:
  - **Log in** and **Log out**
  - **Save**, **Sync now** and **Show conflicts**
  - **File history**, **Recently deleted files** and **Undo a save…**
  - **Share folder…** (also in the menu of a folder), **Add a folder shared with you** and **Manage shares**
  - **Connect this vault's repo** and **Manage this vault's repo**
  - **Logged-in devices** and **Create an invite (admin)**
