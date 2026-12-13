# Federation: implementation plan

This document contains the steps to build [federation between
services](design.md#federation-between-services-proposal), in sequence. Each step was committed
with its tests before the next step. The plan was written on 2026-12-08 against the code at
`b099332`. The steps were built by 2026-12-09 and released with plugin 0.3.1. Before you use the
names below, compare them with the code.

In this document, the **owning** service is the service with the repo of the shared folder
(Marcel). The **home** service is the recipient's own service (Jenny).

## The one idea that keeps it small

On the owning service, a remote user is a usual row in `users`, with a reference to its peer. The
username is `jenny@jennys-server`. The user has no password, and has a hidden vault that the
service makes together with the row. A remote session is then a usual `sessions` row for that
user. All the code that uses user ids operates without changes:

- `resolveMount` and the access rules: the `recipient_id` of a share is the id of the remote
  user, and the mount is in their hidden vault.
- Tree, blob, changes, save, heads, `/live` (`live_grants`, `liveAccess`), `/events`
  (`EventServer.listeners`), `work_changes`, and the author and co-authors of a save. These read
  `author_name` and `author_email` from the row.

Local usernames cannot contain `@`. The `username` schema in `app.ts` permits only letters, digits
and `. _ -`. Thus the two types of name never conflict. `/login` must reject a remote user before
`verifyPassword`.

## Steps

**1. Service name and key** (`S`, done: `src/federation/identity.ts`, schema version 7, `test/federation.test.ts`)

- `config.ts`: `serverName` comes from `VAULT_COLAB_SERVER_NAME`, with the default `publicHost`. It
  must agree with `^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$`. Add it to the test configs, adjacent to
  `autosaveHour`.
- An Ed25519 key pair, which the first start makes with `crypto.generateKeyPairSync('ed25519')`.
  The private key is in a table with one row, `service_key` (schema version 7). The master key
  encrypts it (`encryptSecret`, as for repo credentials). `signBytes` and `verifyBytes` use the key
  pair, and step 3 uses these functions.
- `GET /federation/v1/about`, without a signature: `{name, public_key, version: 1}`.

**2. Schema version 8** (`M`, done. It makes a new `mounts` table, thus `rebuildsTables: true`, and keeps the id counter)

- `peers`: `id`, `name` (unique), `url`, `public_key`, `state` (`active`, `ended`),
  `created_by`, `created_at`.
- `peer_invites`: `code_hash`, `created_by`, `expires_at`, `used_at`.
- `users`: `peer_id` (null for local users). Remote rows have `password_hash = '!'`.
- `mounts`: the new type `remote`, together with `root` and `share`.
  - `offer_id` is its `remote_offers` row. That row gives the peer and the share id at the owning
    service. `remote_mount_id` is the mount id at the owning service.
  - The `CHECK` includes the new type. The name of a remote mount is unique in its vault, the same
    as for a share mount.
  - Until step 7, `/me` does not include remote mounts, and `resolveMount` answers `404` for them.
    Their folders are already mount folders, which the root mount does not include. `/login`
    rejects remote users.
- `remote_offers` (on the home service): `id`, `peer_id`, `remote_share_id`, `recipient_id`,
  `shared_by` (`marcel@marcels-server`), `folder_name`, `mode`, `state`.
- `assertion_uses` (on the owning service): `jti`, `expires_at`, to prevent replays.
- A test in the style of the migration tests in `api.test.ts` ("keeps all the rows when the schema
  changes").

**3. Signed requests** (`M`, done: `src/federation/sign.ts` and `routes.ts`)

- The sender adds these headers: `Vault-Colab-Peer: <its name>`, `Vault-Colab-Created: <unix
  seconds>` and `Vault-Colab-Signature: <base64url Ed25519>`. The signature is over `method \n
  path-and-query \n created \n sha256(body) hex`. This is a small scheme of this project, and not
  the full RFC 9421 (see the design doc). The URL of a peer is an origin, without a path prefix.
- `requirePeer` is a Hono middleware in the sub-app `federationRoutes`, which is mounted at
  `/federation/v1` before the session check.
  - Routes that are registered before it have no signature. These are `about`, and later the
    peering procedure and `session`.
  - It finds the active peer by name, verifies with its key, rejects a time difference of more than
    300 s, and sets `c.get('peer')`.
  - A rejection is `401` with `unsigned`, `unknown_peer` (also for an ended peering),
    `stale_request` or `bad_signature`. A signed request to a path without a route gets `404`, and
    never the `401` of the session check.
- `GET /federation/v1/ping`, signed: `{name, peer}`. Step 4 uses it to test a new peering.
- `peerUser(db, peer, 'jenny')`: only the row `jenny@<peer>` of that peer. Thus a peer acts only for
  its own users.
- `fetchPeer(identity, peer, method, path, json?)`: the client side. It signs the request, sends it
  and returns the JSON. If there is no connection to the peer, the error is `502
  peer_unreachable`. A rejection is `502 peer_error` with `peer_status` and `peer_error`.
- With plain HTTP, a person can send a copied request again in the 300 s. Thus each request between
  peers must have the same result if it is sent again.

**4. Peering** (`M`, done: `src/federation/peering.ts`, schema version 9, the Peers section of the admin page)

- `VAULT_COLAB_PUBLIC_URL` (`ownUrl(config)`): the address at which peers connect to this service,
  as an origin. The default is `https://<publicHost>`, and `http://localhost:<port>` for
  `localhost`. The URL of a peer is also an origin (`peerUrl`).
- `POST /admin/peers/invites` answers `{id, code, url, name, expires_at}`. An invite is for one use
  and is valid for 7 days. The database contains its hash, as for invites.
- `POST /admin/peers` with `{url, code}` uses an invite. The procedure is:
  1. The service that uses the invite fetches `about`.
  2. It calls `POST /federation/v1/peer` on the other service with `{code, name, url, public_key}`.
     The key in the body signs the request (`checkSignature`).
  3. The service that made the invite examines the code. It fetches `about` from the given URL. The
     name and the key must be the same.
  4. The two services store a `peers` row.
- `GET /admin/peers` lists the peers with `plain_http`.
- The two sides reject a name that is the name of the service or of an active peer, with `409
  name_clash` and `name`. Schema version 9 adds `service_key.name`. `serviceIdentity` does not start
  with a different `serverName` while there are active peers.
- `DELETE /admin/peers/{id}` tells the peer (`DELETE /federation/v1/peer`, signed). It ends the
  peering here also when the peer does not answer, and returns `{peer_told}`.
- `endPeering` runs on the two sides and does these steps:
  - It revokes the shares to the users of the peer, deletes their sessions and disables the users.
    They stay as authors.
  - It revokes the `remote_offers` of the peer.
  - It calls the access listeners. Thus live sockets and event sockets close.

  The federation routes call `Federation.accessChanged` directly, because they are before the
  middleware that does this for session requests.
- Admin page: a Peers section with **Invite a service** (the URL, the code, and a warning for plain
  `http://`), a form to use an invite, and **End** for each peer.
- Not done: a list of open peer invites, and a function to revoke one. Invites expire after 7 days.
- A new peering after an ended one makes a new `peers` row. The remote users of the old peer, for
  example `jenny@jennys-server`, still have their usernames. Thus step 6 moves such a row to the new
  peer and enables it, and does not add a second one.

**5. Directory** (`S`, done: `src/federation/directory.ts`)

- `GET /federation/v1/users`, signed: `[{username, author_name, author_email}]` of all the active
  local users (`localDirectory`), never of a remote or disabled user.
- `GET /peers/users`, for all logged-in local users (`403` for a remote user): `{users: [{address:
  'name@server', author_name}], unreachable: [server names]}`. `Directory` joins the lists of all the
  active peers. It fetches each list a maximum of one time each minute, and does not cache an
  unsuccessful fetch. It examines each entry of a list and cuts the list at 10,000 entries.
- The `ShareModal` of the plugin uses `users` as a `<datalist>` on the recipient field. The dialog
  opens without them when the service has no such endpoint or no peers. Until step 6, the service
  rejects a share with `name@server` (`user_not_found`).

**6. Offering a share to a remote user** (`M`, done: `src/federation/shares.ts`, `test/federation-shares.test.ts` with `test/service.ts`)

- `POST /shares` accepts a recipient `name@server` (`parseAddress`). The procedure is:
  1. Find the active peer by its server name, and the user in its directory (`Directory.users`,
     which has a cache of one minute).
  2. `remoteRecipient` makes or updates the remote `users` row and its hidden vault
     (`HIDDEN_VAULT`). If there is a row from an ended peering, it moves to the new peer.
  3. Make the share as before.
  4. Send `POST /federation/v1/offers` with `{share_id, recipient, shared_by, folder_name, mode}`
     (`sendOffer`). If this is not successful, delete the share again. The owner gets the `502`.
- The home service stores a `remote_offers` row (`receiveOffer`). A second request only updates the
  mode. `/me` lists the row as **`remote_offers`**, and not as `shares_offered`: `{id, shared_by:
  'marcel@marcels-server', folder_name, mode, state, service: {id, name, url}}`. The `id` is that of
  the offer. In `shares_offered`, the id of an offer can be the same as that of a local share.
  Plugins from before federation then mount an incorrect share.
- `PATCH` and `DELETE /shares/{id}` send `POST /federation/v1/offers/{share_id}` with `{mode,
  revoked}` (`sendOfferChange`). They send it one time and do not try again. The access check is at
  the owning service. Thus a home service that did not get the message only lists the share for a
  longer time.

**7. Mounting at home** (`M`, done)

- `POST /offers/{id}/mounts` with `{vault_id, name}` does the name checks of a share mount
  (`checkMountName`). Then it sends `POST /federation/v1/shares/{share_id}/accept` with
  `{recipient}`. The owning service mounts the share one time into the hidden vault of the remote
  user, with the name `share-<id>`. It makes the share `active` and answers `{mount_id, mode}`. If the
  share ended there, the answer is `410`, and the offer also ends at the home service.
- `DELETE /offers/{id}` leaves the share. The offer ends at the home service. `POST
  /federation/v1/shares/{share_id}/leave` revokes the share at the owning service. The answer is
  `{owner_told}`. `DELETE /mounts/{id}` of a remote mount removes only the mount, as for a share
  mount. The offer stays, and the user can add it again.
- `/me` lists a remote mount as `{id, kind: 'remote', name, mode, shared_by, repo_id: null, share_id:
  null, state, service: {id, name, url}, remote_mount_id, offer_id}`. The `state` is `revoked` after
  the end of the offer or the peering. `PATCH /mounts/{id}` renames the mount at the home service.
  `MountKind` includes `remote`. Plugins from before federation ignore these mounts.

**8. Remote sessions** (`M`, done: `src/federation/sessions.ts`)

- Home service: `POST /peers/{id}/assertion` for a logged-in local user answers `{assertion,
  expires_at}`. The assertion is `base64url(json) + '.' + base64url(signature)`. The JSON is `{iss,
  aud, sub, iat, exp: iat + 60, jti}`. A remote user gets none (`403`).
- Owning service: `POST /federation/v1/session` with `{assertion, device_name}` (`redeemAssertion`).
  The request has no signature, because the assertion is the proof. These are the conditions:
  - The active peer `iss` signed the assertion, and `aud` is the name of this service.
  - The time is not more than 60 s from `exp` and `iat`, because the clocks can be different.
  - `jti` is not used (`assertion_uses`, with the peer and the jti as the key).
  - The user `sub@iss` exists. If not, the answer is `403 nothing_shared`.

  The answer is `{token, username, vault_id}`, where `vault_id` is the hidden vault, for `heads`. A
  rejection is `401 bad_assertion`. `/login` uses the same `createSession` in `session.ts`.
- The session of a remote user has access only to `REMOTE_USER_ROUTES` in `app.ts`: `GET /me`, `POST
  /logout`, heads, and tree, blob, changes, commit, save and live of a mount. All the other routes
  answer `403`. `/live` and `/events` accept its token as all others.
- The sessions end with the last share to the user (`endIdleRemoteSessions`, when a share is stopped
  or left), and with the peering. They also end when the home service disables the account. Then the
  home service sends `POST /federation/v1/users/{name}/disabled` to all the active peers
  (`endSessionsAtPeers`, also after a change of the password). This deletes the sessions of that user
  and closes their sockets.

**9. The plugin with several services** (`L`, done: `src/services.ts`, `src/live/managers.ts`, `test/federation.test.ts`. Tested in Obsidian on 2026-12-09)

- Settings: `remoteSessions: Record<serverName, {url, token, vaultId, username}>`, together with
  `token`. The plugin clears them at a logout, at a new login, and when the home session ends. At a
  logout, it first ends each session at its service.
- `ApiClient.renew`: if there is no session, or after a `401`, get a new session and send the request
  one more time. `Services` gives each peer service a client. Its `renew` gets an assertion from the
  home service (`POST /peers/{id}/assertion`) and exchanges it at the peer (`POST
  /federation/v1/session`). There is only one renewal for each service at a time.
- On the device, each mount keeps its id at the home service, also in the sync state. `Services` is
  the `SyncApi` of the one `SyncEngine`. It sends the tree, blob, changes, save and live requests of
  a remote mount to its service, with `remote_mount_id`. If the offer or the peering of a remote mount
  ended, it answers `410`. Thus the folder goes away from the device, as for an ended share.
  `mountContexts` uses remote mounts as share mounts. `SyncEngine` did not change.
- `Services.heads` joins the heads of the home service with those of each peer for its remote mounts,
  with the ids of the home service. Automatic sync, the number of unsaved files and Save use this.
- `LiveManagers`: one `LiveManager`, and thus one WebSocket, for each service ('' for the home
  service). The cursor of a remote user shows `jenny@jennys-server`, in the color that she has at
  home.
- There is an `EventsClient` for each peer service with remote mounts. It starts when there is a
  session there, and starts again at each renewal. Its mount ids are changed to those of the home
  service. Automatic sync uses only events while all the event sockets are connected.
- **Add a folder shared with you** and **Manage shares** also list remote offers. They add or leave
  them through `/offers`. Notices show the name of the folder and its owner, never a URL.

**10. Tests and dev setup** (`M`, done)

- `packages/service/test/service.ts` starts full services with live editing and events. Each service
  has its own port in one process (`federated`). It also makes the peering.
  - `test/federation-shares.test.ts` includes offers, mounts, the stop and the leave of a share, and
    sessions and their ends.
  - `packages/plugin/test/federation.test.ts` uses two devices. It includes a sync in the two
    directions, a save with the recipient as the author, and a renewed session. It also includes
    events, live editing between services, and the end of a share.
  - `test/federation.test.ts` includes the start and the end of a peering.
- `scripts/dev/server.sh` reads `PORT`, `VAULT_COLAB_DATA_DIR` and `VAULT_COLAB_SERVER_NAME` from the
  environment. `npm run dev:federation` (`scripts/dev/federation.sh`) starts `alices-server` on 8788
  and `bobs-server` on 8789, with their data in `dev/federation/`. `npm run dev:setup:federation`
  gives Alice a vault on one service and Bob a vault on the other, and makes the peering. The test
  procedure is in the README.
- Not done: two containers, or two machines, for example a server and a laptop.

## Order and checks

Steps 1 to 3 have no visible effect and can be merged one by one. Steps 4 to 8 change only the
service, and the API tests of each step are its check. The check of step 9 is in Obsidian, with the
dev setup of step 10. Bob is on the second service and logs in only there. He edits the shared folder
of Alice live, and her save commits it with Bob as the author.
