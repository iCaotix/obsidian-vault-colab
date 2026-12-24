# Data model

The service keeps its tables in SQLite, and one full bare clone for each connected repo. Only the Git repos and their clones contain note content.

The service never uses an id again. All the tables with ids that the API gives out use `AUTOINCREMENT`. Thus a new row never gets the id of a deleted row. This is necessary because the plugin keeps its sync state by mount id. The HTTP cache of a device can also still contain answers for an old id. If a vault moves to a different repo, it gets a new root mount. Its first sync then uploads the files, and does not read them as deleted on the remote side.

## users

| Column | Type | Notes |
| --- | --- | --- |
| `id` | integer | Primary key |
| `username` | text | Unique |
| `password_hash` | text | Argon2id. Empty for an account without a password, which logs in with setup links |
| `author_name`, `author_email` | text | In all the commits of the user |
| `is_admin` | boolean | |
| `state` | text | `active`, `disabled` |
| `invited_by` | integer | References `users` |

## invites

| Column | Type | Notes |
| --- | --- | --- |
| `token_hash` | text | Primary key, SHA-256 of the invite token |
| `created_by` | integer | References `users` (an admin) |
| `expires_at` | timestamp | 7 days after the invite is made |
| `used_by`, `used_at` | integer, timestamp | Set when a user uses the invite. An invite is valid for one use. `used_at` controls this, because `used_by` is cleared when its account is deleted |
| `label` | text | Optional, for example "for Anna", for the admin page |

## setup_codes

| Column | Type | Notes |
| --- | --- | --- |
| `id` | integer | Primary key |
| `code_hash` | text | Unique, SHA-256 of the code in the setup link |
| `user_id` | integer | References `users`: the account of the link |
| `vault_id` | integer | References `vaults`, or null: the vault for the device |
| `created_by` | integer | References `users`: the admin, or the user for their own device |
| `expires_at` | timestamp | 7 days after the code is made, or 15 minutes for a code from the user |
| `used_at`, `used_device` | timestamp, text | Set when the link is used. A link is valid for one use |

## sessions

| Column | Type | Notes |
| --- | --- | --- |
| `id` | integer | Primary key, identifies the session in the list of sessions |
| `token_hash` | text | Unique, SHA-256 of the token |
| `user_id` | integer | References `users` |
| `device_name` | text | From the plugin, for the list of sessions |
| `client_version` | text | The last plugin version that the device sent in `x-vault-collab-version`, for the admin page |
| `last_used_at`, `expires_at` | timestamp | Expires 90 days after the last use |

## audit_log

| Column | Type | Notes |
| --- | --- | --- |
| `id` | integer | Primary key. The admin page uses it to load older entries |
| `at` | timestamp | Indexed. Entries older than 365 days are deleted, a maximum of one time each hour |
| `actor` | text | The username of the person who did the action. Null if no user was logged in |
| `action` | text | For example `account.created`, `login.failed`, `repo.disconnected` |
| `target`, `detail` | text | The object of the action and its details, by name. Never a secret or note content |

## vaults

| Column | Type | Notes |
| --- | --- | --- |
| `id` | integer | Primary key |
| `user_id` | integer | References `users` |
| `name` | text | Unique for each user |

## repos

| Column | Type | Notes |
| --- | --- | --- |
| `id` | integer | Primary key |
| `url`, `branch` | text | Clone URL and branch |
| `auth_kind` | text | `ssh` or `https`. `none` only on a service that is started for tests ([Development and testing](development.md)) |
| `secret_enc` | blob | The SSH private key or the HTTPS token, encrypted with AES-256-GCM and the master key |
| `public_key` | text | Only for SSH. The owners can see it |
| `host_key` | text | The recorded SSH host key |
| `known_head` | text | The last head that the service fetched or pushed |
| `size_bytes` | integer | The packed size of the clone after the last fetch or push, for the size alert |
| `size_alert_step` | integer | The number of bytes between warnings, default 1 GB |
| `state` | text | `unverified`, `ok`, `no_push`, `unreachable` |

## repo_owners

| Column | Type | Notes |
| --- | --- | --- |
| `repo_id`, `user_id` | integer | Together the primary key: many users for each repo, many repos for each user |
| `added_by` | integer | References `users` |

## file_dates

The time of the last change of each file ([Working copy and Save](working-copy.md)). `repo_id` and `path` are together the primary key.

| Column | Type | Notes |
| --- | --- | --- |
| `repo_id` | integer | References `repos` |
| `path` | text | Repo path |
| `sha` | text | The blob of the file at that time. The row applies only to this blob |
| `mtime` | integer | In milliseconds |

## lfs_blobs

Git LFS ([Git LFS per repo](git-lfs.md)). A pointer blob in a tree of the repo, and the content of its object. Trees, diffs and blob reads show the content in place of the pointer.

| Column | Type | Notes |
| --- | --- | --- |
| `repo_id` | integer | References `repos` |
| `pointer_sha` | text | The blob of the pointer file. Primary key with `repo_id` |
| `content_sha` | text | The sha of the content as a usual blob, which the devices see. Unique with `repo_id` |
| `oid`, `size` | text, integer | The SHA-256 and the size of the object in `lfs/objects/` of the clone |
| `uploaded` | boolean | The LFS server of the repo has the object. A push uploads the objects without it first. A new verify sets it to false, because the host can be a different one |

## shares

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

## mounts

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

## live_documents and live_grants

These tables are for [live co-editing](live-editing.md).

| Column | Type | Notes |
| --- | --- | --- |
| `live_documents.id` | text | Primary key, the opaque document id |
| `live_documents.repo_id`, `path` | integer, text | The file in the repo. Unique together |
| `live_grants.user_id`, `document_id`, `mount_id` | integer, text, integer | Together the primary key: the ids that `POST /mounts/{id}/live` gave to a user, and the mount for each |
| `live_grants.issued_at` | timestamp | |

A grant only identifies the mount. When a connection opens a document, the service applies the access rules of the mount again. Thus a grant has no effect if its share ended or its mount was removed.

## live_state and live_updates

These tables protect the live documents against a [crash](live-editing.md).

| Column | Type | Notes |
| --- | --- | --- |
| `live_state.document_id` | text | Primary key, references `live_documents` |
| `live_state.base_sha`, `base_text` | text | The last blob that agreed with the document, and its text |
| `live_state.snapshot` | blob | The full Yjs state of the document at its load or its last commit |
| `live_state.typed` | text | The number of bytes that each user typed after the last commit, as JSON, for the author |
| `live_updates.document_id`, `user_id`, `data` | text, integer, blob | All the Yjs updates after the snapshot, in sequence. `user_id` is empty for the updates of the service |

When a document is committed and closed, the service deletes its rows in these two tables.

## session_ends

The peers that must still end the sessions of a user of this service ([Federation](federation.md)). The service deletes a row when the peer answers.

| Column | Type | Notes |
| --- | --- | --- |
| `id` | integer | Primary key. A newer message for the same peer and user gets a new id |
| `peer_id` | integer | References `peers`. Unique together with `username` |
| `username` | text | A name and not an id, because the account can be deleted before the peer answers |
| `created_at` | timestamp | |

## snapshots

The encrypted [web pages](web-pages.md).

| Column | Type | Notes |
| --- | --- | --- |
| `id` | text | Primary key, 128 random bits as base64url. The name of the file in `snapshots/` |
| `user_id` | integer | References `users`. Indexed |
| `size_bytes`, `received_bytes` | integer | The size of the file, and the bytes that came. A page is readable when the two are the same |
| `received_at` | timestamp | The end of the last piece that came. Empty before the first piece. If an unfinished page gets no piece for 1 hour, the service deletes it |
| `created_at`, `updated_at`, `expires_at` | timestamp | `updated_at` is empty for a page without an update. `expires_at` is empty for a page that is never deleted |
| `share_enc` | blob | The key, the title and the path as JSON, encrypted with the master key. Empty for an update in progress, and for a page whose key is only on a device |
| `vault_id` | integer | The vault of the path. References `vaults`. Empty after the deletion of the vault |
| `replaces` | text | For an update in progress: the page that gets this file. References `snapshots` |

**Clones.** There is one full bare clone for each repo, with all the history and all the blobs. After a force push, it also keeps the replaced commits ([History](history.md#the-rules)). It is at `clones/<repo id>.git` in the data directory of the service. An upload from a device ([Large files](large-files.md)) is in `uploads/` there only during the transfer. The encrypted web pages are in `snapshots/` ([Web pages](web-pages.md)). The service makes that folder empty when it starts. Each clone also contains the working copy of its repo, with the changes that are synced but not saved ([Working copy and Save](working-copy.md)). The backup of the working copy is a ref on the host of the repo. If a clone is lost, the service fetches it again, with that ref.

**Plugin state, for each device.** The plugin keeps its state in its own folder, `<config dir>/plugins/vault-collab/`. `data.json` contains the vault id, the vault that it synced, the renames of web pages that the service does not have yet, and settings, for example the ignore list. The folder `state/` contains the sync state. These two do not sync. The session tokens of the home service and of the peers are in the keychain of Obsidian, as the entry `vault-collab-tokens`, and not in `data.json`. The code files of the plugin (`main.js`, `manifest.json`, `styles.css`) sync as all other files. `state/` contains:

- for each mount: the head commit at the last sync, and a map `path → {sha, size, mtime}`
- for text files: a copy of the base content, thus merges operate offline
- the renames from the `rename` event of the vault after the last sync
