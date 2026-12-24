# Access rules and security

The service applies all the access rules and is the only part that has the credentials. Recipients never get a credential for the owner's repo, or its address. All reads and writes go through the clone of the service, after the checks below. Steps 2 to 5 are in one module, `domain/mounts.ts`, which has its own tests (`test/mounts.test.ts`). All the routes that read or write notes use this module.

## For each request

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
6. In one mount, reject a change to a path if only its letter case is different from a second path. macOS and Windows cannot store the two files. The answer is `409 case_collision` with the two paths. The plugin does not include those paths in that sync, syncs all the other files, and lists the paths in a notice. The same applies to a path that Git has in two forms of Unicode.

## What a recipient can and can't see

| Can see | Cannot see |
| --- | --- |
| The current files in the shared folder | Commits, messages, authors, diffs, older versions |
| The username of the owner and the name of the shared folder | Other paths in the owner's repo, or the host of the repo |
| That `head` changed between syncs | The other recipients of the folder |

**Who sees whom.** The share dialog suggests recipients. Thus all the users of a service can list its other active users, with the username and the author name. Peers get the same list. A remote user cannot list them.

## Credentials

- The service has push access to all the connected repos. Thus it is the most valuable target in the system. The stored credentials are encrypted with a master key from the secrets of the deployment. The key is never stored together with the database.
- SSH deploy keys are the default, because each key opens only one repo. An HTTPS token gives all the access that its owner permitted. Thus the plugin asks for a token that is limited to that repo.
- A credential never goes to a different host automatically. All the owners can change the URL. If an HTTPS repo moves to a different scheme, host or port, the same request must contain a username and a token. Without this rule, a co-owner can get a token that a different owner entered. An SSH deploy key can stay, because the authentication does not show the key.
- The service records the SSH key of each host at the first connection. If the key changes, the service stops with `unreachable`.
- The service rejects a repo URL if git can read it in a different way than the service. These are URLs with a backslash, spaces, `?` or `#`, or of the form `helper::address`. It also rejects an HTTPS URL with a username, because the token in it is then stored and logged without encryption. Git can use only the protocol of the repo.
- An error about the host of a repo contains the host and the repo. Thus the recipient of a share gets only the code of the error.
- The service never pushes with force. Thus it cannot delete history, also with a credential that permits this.
- The edit of a recipient uses the credential of the owner, but only through a commit that the service made from examined paths. The recipient cannot run other Git commands with it.

## Trust boundaries

- TLS ends at Caddy. The connections to Git hosts use SSH or HTTPS.
- **Private hosts.** The host of a repo must not be a private address (loopback, private ranges, link-local, unique local). The admin can permit hosts in `VAULT_COLLAB_PRIVATE_GIT_HOSTS`. Without this rule, an owner can make the service connect to hosts to which only the service has access, and read the error.
  - When a user adds a repo or changes its URL, the service examines the text of the URL. A verify also examines all the addresses of the host name. Thus it also rejects an address that is written as a number, for example `2130706433` or `0x7f.1`.
  - If an IPv6 address represents an IPv4 address, the rules for the IPv4 address apply.
  - Git does not follow HTTPS redirects.
  - There is no protection against a name that gets a different address after the verify.
- The operator of the service can read all the connected vaults. This is accepted ([Non-goals](../design.md#non-goals)).
- After the owner revokes a share, the change applies to the next request of the recipient, because each call examines the state of the share.
- **Rate limits** are token buckets. They permit a group of requests up to the limit and fill again in one minute.
  - Each user has 60 commit requests and 600 other requests in one minute. Uploads are in the second group.
  - `/login`, `/register` and `/setup` permit 10 attempts in one minute for each client address. `/login` and a change of the password permit 10 for each username.
  - The web pages (`/s/…`) permit 60 requests in one minute for each client address.
  - An IPv6 client counts by its /64 network, because one connection has that number of addresses or more.
  - Above a limit, the answer is `429 rate_limited` with `Retry-After`. The plugin waits and tries again. Thus a large first sync becomes slower, but does not stop.
  - Behind Caddy, the client address is the last `X-Forwarded-For` entry (`VAULT_COLLAB_TRUST_PROXY=1`). The buckets are in memory.
- **Memory before a login.** The container has 256 MiB. Thus there is a limit on the data that a client can keep in the memory of the service before its login. Each client address can have 100 WebSockets, and 100 incomplete request bodies of 64 KiB or less. Each `/live` socket can send 256 KiB before the authentication of its first document. The limits are for each address. Thus many addresses together can use more than the memory. The container then starts again.
- **Memory after a login.** For all the users together, the changes in progress use a maximum of two of the largest bodies. One user can use one of them. Thus the large changes of one user do not block the others, but those of two users together can. The plugin waits after the `429` and tries again. The check of the `.gitignore` files has [its own limits](gitignore.md#the-limits).
- **File transfers.** One user can have 6 downloads and 16 uploads at the same time, and all the users together 12 and 32. The downloads of web pages have their own limit: 6 for each client address, and 12 for all addresses together. Thus readers without an account cannot block the downloads of the users. Above that, the answer is `429`, and the plugin waits. A transfer without progress for 30 seconds ends (`http/transfers.ts`). The reason is that a phone that loses its network frequently does not close the connection. Its download then uses a git process and approximately 4 MiB without a time limit. Its upload prevents the next attempt for the same piece.
- **Maximum file size:** `VAULT_COLLAB_MAX_FILE_MB` sets it. The service never has a file larger than 1 MiB fully in memory ([Large files](large-files.md)). All its git processes have `core.bigFileThreshold` at 1 MiB. Thus git stores, packs and pushes such a file as a stream. Without this, git has the file in memory more than one time to look for deltas.

  The devices control the maximum. The plugin has a file fully in memory while it hashes and sends it.
- **Request bodies:** the limit is 64 KB. A commit has a limit of 8 MiB as base64 and 1 MiB for the JSON around it. A save and a revert have the same limit, because their list can contain 10,000 paths. An upload has the maximum file size as its limit. These larger limits apply only after the session check. Thus, for a client without a session, the service never buffers more than 64 KB. The service rejects a larger body with `413 body_too_large` when it passes the limit, or immediately if its `Content-Length` shows this (`bodyLimit` of Hono). For an upload, the service counts the bytes while it streams them to the disk (`413 file_too_large`). `bodyLimit` of Hono keeps a body without a `Content-Length` in memory to count it.

## On the public internet

This section is about attacks by a person from outside, by a user with bad intentions, by a hostile peer and by a hostile Git host. Most of the tests are in `test/survives.test.ts` and `test/security.test.ts`.

### What holds

- Without a session, a client has access only to the login, `/register`, `/setup`, the files of the admin page, `/healthz`, the federation routes and the web pages (`/s/…`). A web page is encrypted, and a client needs the key from the link. Its content runs no script and loads nothing from other hosts, also if its user has bad intentions ([The viewer page](web-pages.md#the-viewer-page)). All the requests of the admin page are only for an admin.
- Passwords use Argon2id with the minimum profile of OWASP. The time of a login is the same for an unknown name, for an account without a password and for all others. Session tokens have 256 random bits. Invites and setup codes have 192. The database contains only their SHA-256, and the service finds them by it. A code is valid for one use.
- After a new password, or after the end of a device's session, the setup links that the user made are also not valid. Thus a lost device cannot use a link to log in again.
- The admin page runs only its own script (`default-src 'none'`). A different page cannot show it in a frame. It shows all values as text, and keeps its token in `sessionStorage`. The API sends no CORS headers.
- The URLs of requests to the service never contain a token or a code. Thus access logs do not contain them.
- The clones of the service are bare. Thus the service does not check out or run files of a repo. The only exception is the text of the `.gitignore` files, which it writes into a temporary folder for `git check-ignore`.

### What the deployment has to do

- Caddy must forward all paths except `/admin` and `/admin/*`. These must answer only from the LAN or a VPN. The plugin does not use them.
- Set `VAULT_COLLAB_TRUST_PROXY=1`. Only Caddy must have access to the port of the service. A client with direct access can set its own `X-Forwarded-For`, and then the limits for each address have no effect.
- Use the container options of `compose.yaml`: read-only, `/tmp` in memory, no capabilities, `no-new-privileges`, and a limit on the number of processes. The smoke test uses the same options.

### What is accepted

- A person who knows a username can use its 10 logins in each minute. The owner of the name then cannot log in with the password. This has no effect on devices that are already logged in, and a setup link is still valid.
- We trust invited users not to fill the disk or the memory intentionally. There is no storage limit, except for the web pages of each user. One user can have 20 sockets with 50 live notes each.
- An incorrect login is an entry in the audit log, which stays for one year. The maximum from one address is approximately 15,000 in one day.
- The administrator of the Docker host can read the master key in the environment of the container.
- A host name that gets a private address only after the verify (see above).
