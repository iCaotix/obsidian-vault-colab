# Federation between services

Without federation, all the people in a share must have an account on the same service. With federation, each person can run their own service and share folders with users of other services. Marcel's repo is connected to his service, and Jenny's repo to hers. Each of them can share a folder with the other.

**The model: identity at home, content at the owner's service.** Each service is the only one that uses its repos, controls access to them and has their credentials. The home service of a user confirms their identity. The service that owns a repo controls the user's access to it.

Jenny logs in only at her own service. For a folder that Marcel shares with her, her devices get a session on Marcel's service through her service. Jenny does not see this. The devices sync, edit live and get events directly there. The two services never have the credentials of the other. Jenny also never gets the location of Marcel's repo.

**Example.**

1. Marcel and Jenny, as the admins of their services, make a peering.
2. Marcel shares `Projects/Trip` with `jenny@jennys-server`. His share dialog found this user in the directory of Jenny's service.
3. Jenny's service lists the offer, and she mounts it as `Trip` in one of her vaults.
4. Her devices get a session on Marcel's service and sync the folder there. Her edits go into the working copy of Marcel's repo. A save commits them with Jenny's author name and email, as for all recipients.

**Pieces.**

- **Service names.** Each service has a name that its admin sets, `VAULT_COLLAB_SERVER_NAME`. It contains lower-case letters, digits, dots and dashes, for example `jennys-server` or `notes.example.org`. It is not a domain, and a domain is not necessary. Thus a peering is possible between two containers, or between a server and a laptop on one LAN. The address of a remote user is `username@server-name`. The users of the same service use only their username.
- **Peering.** An admin makes a peer invite on one service: its URL, its name, its public key and a code for one use. The other admin enters it. The two services exchange names and Ed25519 public keys. Each keeps a `peers` row with the URL, the name, the public key and the state.
    - A peering is rejected if the name of the peer is the name of the service or of an existing peer. The message shows the name. One admin must then first rename their service. The name of a service cannot change while it has peers, because it is part of the addresses.
    - The two sides can end a peering.
    - The URL can be plain HTTP, for a LAN or a test. The requests always have a signature. But with plain HTTP, content and session tokens go through that network without encryption. The invite page tells this.
- **Server-to-server requests** at `/federation/v1/…`. The sender signs the name of the receiver, the method, the path, a timestamp and the hash of the body with its Ed25519 key. The receiver compares the signature with the key that it stored for that peer. It rejects a request that is more than five minutes old.
    - The name of the receiver prevents an attack by a hostile peer. Without it, the peer can send a received request to a third service as a request of the first sender. An example is a request that ends a peering.
    - The service reads an answer from a peer up to 4 MiB.
    - A peer acts only for its own users. A request for `jenny` applies only to the remote user `jenny@jennys-server`.
- **Directory.** Each service answers `GET /federation/v1/users` to its peers with the username, the author name and the author email of all its active users. The federation of Nextcloud does the same. The share dialog suggests `name@server-name` from this list. A service keeps the remote users with whom it shares in `remote_users` (peer, username, author name and email, updated from the directory). They are for commit authors, the list of shares and the admin page.
- **Shares to remote users.** The recipient of a share is a local user or a remote user. An offer goes to the service of the recipient (`POST /federation/v1/offers`), which lists it with her other offered shares. When she mounts it, her service stores a mount of the type `remote` in her vault: the peer, the share id at the owning service and the folder name. Her service tells the owning service, and the share becomes `active`. The stop of a share, the leave of a share and a change to read-only use the same method, and apply to open connections immediately.
- **Sessions for remote users.** The plugin asks its home service for an assertion for a peer (`POST /peers/{id}/assertion`). This is a token that is valid for one minute. The home service signs it, and it contains the user and that peer. The plugin sends it to the owning service (`POST /federation/v1/session`). That service examines the signature, the audience and the expiry time. It answers a session that is limited to the share mounts of that remote user. These sessions show in the admin page of the owner. They end with the share, with the peering, or when the home service tells that the account is disabled or that its login or password changed.
- **The plugin** keeps a session for each service. `GET /me` at the home service lists a remote mount with the URL of the owning service and the id of the mount there. The sync, the live notes and the events of that mount go to that service. There is one live WebSocket and one event socket for each service. When its session there is missing or ended, the plugin asks for a new assertion. Thus the user never logs in there. Cursors show `jenny@jennys-server`.
- **What does not change.** On the owning service, a remote user is a usual recipient and uses the same endpoints: access rules, path checks, the working copy, Save, conflict handling, live editing and events. The recipient's own service never sees the shared content.

**Reachability.** The services must have a connection to each other. The devices of a recipient must have a connection to the owning service. The two use the URL of the peering. This can be a public name, a LAN address, or one network between households, for example a WireGuard or Tailscale mesh. This is part of each deployment, and not of the design. Tests and development use two services in one process, two containers, or two machines, for example two servers, or a server and a laptop.

**The protocol between services.** On the owning service, a remote user is a row in `users` with a reference to its peer (`peer_id`), no password, and a hidden vault for the share mounts. Local usernames cannot contain `@`. Thus the two types of name never conflict. All the code that uses user ids operates for remote users also.

- **Signature.** The headers are `Vault-Collab-Peer` (the name of the sender), `Vault-Collab-Created` (Unix seconds) and `Vault-Collab-Signature` (Ed25519, base64url). The signature is over `receiver \n method \n path-and-query \n created \n sha256(body) hex`. This is a small scheme of this project, and not RFC 9421. Each request between peers must have the same result if it is sent again, because a person can copy a request that goes through plain HTTP.
- **Versions.** The services send the version of the [protocol](api.md#versions) with each request and each answer. If the versions of two services cannot operate together, a peering is rejected, and the other requests get an error that tells which service to update. The peering and its shares stay.
- **Without a stored key.** `GET /federation/v1/about` has no signature. The key in the body of `POST /federation/v1/peer` signs that request. `POST /federation/v1/session` has no signature, because the assertion is the proof.
- **Assertion:** `base64url(json) + '.' + base64url(signature)`, with the fields `iss`, `aud`, `sub`, `iat`, `exp` and `jti`. Each `jti` is valid for one use (`assertion_uses`).
- **Routes of a remote session.** `REMOTE_USER_ROUTES` in `app.ts` lists them. All the other routes answer `403`.
- **Offers.** The home service stores an offer in `remote_offers`. `/me` lists it as `remote_offers` with the id of the offer, and not in `shares_offered`, because the id of a local share can be the same. `POST /offers/{id}/mounts` adds it, and `DELETE /offers/{id}` leaves it.
- **Messages that are sent one time.** A service tells a peer only one time about a changed or ended share. The access check is at the owning service. Thus a home service that did not get the message only lists the share for a longer time.
- **The end of sessions** must arrive, because a lost device keeps its access until then. This message goes to all the active peers when an account is disabled, when its login or password changes, or when the user or the admin ends the session of one device. The message does not tell which device this is. Thus the peer ends all the sessions of the user. The transaction that makes the change writes one row for each peer into `session_ends`. The service sends the messages immediately, and then again each minute and when it starts, until the peer answers. The row also goes away when the peering ends, or when the peer answers that there is no peering. The devices that are still logged in then get new sessions, also after a late message.
- **On the device,** each mount has its id from the home service, also in the sync state. `Services` sends the requests of a remote mount to its service, with `remote_mount_id`.
- **A new peering after an ended one** makes a new `peers` row. The rows of the remote users of the old peer move to it.

**Trust.**

- A peer confirms the identity of its own users. A hostile peer can act as each of them. Thus it has access to all the folders that are shared with them, but to no other folder, repo URL or credential.
- The directory gives usernames and author identities to all the peers. Author emails are noreply addresses by default. Thus a real address goes out only if a user set one.
- The end of a peering revokes all the shares with its users and ends their sessions immediately.

**The alternative: the home service relays.** Jenny's devices connect only to her service. Her service then forwards all the mount requests, the live documents and the events to Marcel's service for her. The devices then only use their own service. But this has disadvantages. Her service sees and forwards all the shared content. A relay of Yjs documents and events between two Hocuspocus servers is much more code. Each request also goes through one more server. For the user, there is no difference, because she logs in at her home service in the two alternatives. Thus a relay is still possible later, if devices frequently have no connection to an owning service.

## Decisions

- A user logs in only at their own service. The internal operation of the devices is not important for the user. Thus the devices get sessions at the owning service, and no service relays the content of a different one.
- Peers get the list of all the users of a service, as in the federation of Nextcloud.
- A service has a name that its admin sets, and not a domain. Thus a peering is possible on a LAN and in tests. A name that is already in use is rejected at the peering.
- Each deployment controls how services and devices connect to each other.
