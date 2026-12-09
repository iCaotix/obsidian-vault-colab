# Federation: implementation plan

The steps to build [federation between services](design.md#federation-between-services-proposal),
in order, each one committed with its tests before the next. Written on 2026-12-08 against
the code at `b099332`; check the names below against the code before relying on them.
Below, **owning** is the service whose repo holds the shared folder (Marcel's), and **home**
is the recipient's own service (Jenny's).

## The one idea that keeps it small

On the owning service, a remote user is an ordinary row in `users`, marked with the peer it
belongs to: username `jenny@jennys-server`, no password, and a hidden vault created with
the row. A remote session is then an ordinary `sessions` row for that user. Everything that
keys on user ids works unchanged:

- `resolveMount` and the access rules: a share's `recipient_id` is the remote user's id, and
  the mount sits in their hidden vault;
- tree, blob, changes, save, heads, `/live` (`live_grants`, `liveAccess`), `/events`
  (`EventServer.listeners`), `work_changes` and the save's author and co-authors, which
  read `author_name` and `author_email` from the row.

Local usernames can't contain `@` (the `username` schema in `app.ts` allows letters, digits
and `. _ -` only), so the two kinds never clash. `/login` must refuse a remote user outright,
before `verifyPassword`.

## Steps

**1. Service name and key** (`S`, done on the `federation` branch: `src/federation/identity.ts`, schema version 7, `test/federation.test.ts`)

- `config.ts`: `serverName` from `VAULT_COLAB_SERVER_NAME`, default `publicHost`; checked
  against `^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$`. Add it to the test configs, next to
  `autosaveHour`.
- An Ed25519 key pair, made on first start with `crypto.generateKeyPairSync('ed25519')`,
  the private key stored encrypted with the master key (`encryptSecret`, as for repo
  credentials) in a one-row table `service_key` (schema version 7). `signBytes` and
  `verifyBytes` sign and check with it; step 3 builds on them.
- `GET /federation/v1/about`, unsigned: `{name, public_key, version: 1}`.

**2. Schema version 8** (`M`, done on the `federation` branch; rebuilds `mounts`, so `rebuildsTables: true`, and carries its id counter over)

- `peers`: `id`, `name` (unique), `url`, `public_key`, `state` (`active`, `ended`),
  `created_by`, `created_at`.
- `peer_invites`: `code_hash`, `created_by`, `expires_at`, `used_at`.
- `users`: `peer_id` (null for local users); remote rows have `password_hash = '!'`.
- `mounts`: kind `remote` beside `root` and `share`, with `offer_id` (its `remote_offers`
  row, which names the peer and the owning service's share id) and `remote_mount_id` (the
  owning service's mount id); the `CHECK` widened, and a remote mount's name unique in its
  vault like a share mount's. Until step 7, `/me` leaves remote mounts out and
  `resolveMount` answers `404` for them; their folders already count as mount folders that
  the root mount leaves alone. `/login` refuses remote users.
- `remote_offers` (on the home service): `id`, `peer_id`, `remote_share_id`, `recipient_id`,
  `shared_by` (`marcel@notes.icaotix.de`), `folder_name`, `mode`, `state`.
- `assertion_uses` (on the owning service): `jti`, `expires_at`, against replays.
- A test in the migration style of `api.test.ts` ("keeps every row when the schema moves").

**3. Signed requests** (`M`, done on the `federation` branch: `src/federation/sign.ts` and `routes.ts`)

- The sender adds `Vault-Colab-Peer: <its name>`, `Vault-Colab-Created: <unix seconds>`
  and `Vault-Colab-Signature: <base64url Ed25519>` over
  `method \n path-and-query \n created \n sha256(body) hex`: a small scheme of our own
  rather than full RFC 9421, as the design doc says. A peer's URL is an origin: no path
  prefix.
- `requirePeer`, a Hono middleware in the sub-app `federationRoutes`, mounted at
  `/federation/v1` before the session check: routes registered before it (`about`, and
  later the peering handshake and `session`) stay unsigned. It looks up the active peer by
  name, verifies with its key, refuses more than 300 s of skew, and sets `c.get('peer')`.
  Refusals are `401` with `unsigned`, `unknown_peer` (also for an ended peering),
  `stale_request` or `bad_signature`. A signed request to a path nothing answers is `404`,
  never the session check's `401`.
- `GET /federation/v1/ping`, signed: `{name, peer}`, for step 4 to check a new peering.
- `peerUser(db, peer, 'jenny')`: the row `jenny@<peer>` of that peer only, so a peer acts
  only for its own users.
- `fetchPeer(identity, peer, method, path, json?)`: the client side, which signs, sends
  and answers the JSON; an unreachable peer is `502 peer_unreachable`, a refusal `502
  peer_error` with `peer_status` and `peer_error`.
- Within the 300 s a captured request can be replayed over plain HTTP, so what peers send
  each other must be idempotent.

**4. Peering** (`M`, done on the `federation` branch: `src/federation/peering.ts`, schema version 9, the admin page's Peers section)

- `VAULT_COLAB_PUBLIC_URL` (`ownUrl(config)`): where peers reach this service, an origin;
  `https://<publicHost>` by default, `http://localhost:<port>` for `localhost`. A peer's URL
  is an origin too (`peerUrl`).
- Admin API: `POST /admin/peers/invites` answers `{id, code, url, name, expires_at}` (single
  use, 7 days, stored hashed like invites); `POST /admin/peers` with `{url, code}` redeems
  one: the redeeming service fetches `about`, then calls `POST /federation/v1/peer` on the
  inviting one with `{code, name, url, public_key}`, signed with that key
  (`checkSignature` against the key in the body). The inviting service checks the code,
  fetches `about` back at the URL it was given and requires the same name and key, then
  both store a `peers` row. `GET /admin/peers` lists them with `plain_http`.
- A name equal to the service's own or an active peer's is refused on both sides with
  `409 name_clash` and `name`. Schema version 9 adds `service_key.name`: `serviceIdentity`
  refuses to start with another `serverName` while there are active peers.
- `DELETE /admin/peers/{id}` tells the peer (`DELETE /federation/v1/peer`, signed), and
  ends it here even when the peer cannot be told, answering `{peer_told}`. `endPeering`,
  on both sides: shares to the peer's users revoked, their sessions deleted and the users
  disabled (they stay as authors), the peer's `remote_offers` revoked, and the access
  listeners told, so live and event sockets close. The federation routes call
  `Federation.accessChanged` themselves: they sit before the middleware that does it for
  session requests.
- Admin page: a Peers section with **Invite a service** (URL and code, a warning on plain
  `http://`), a form to redeem one, and **End** per peer.
- Not done: a list of open peer invites and revoking one; they expire after 7 days.
- Re-peering after an ending makes a new `peers` row; the old peer's remote users, such as
  `jenny@jennys-server`, still hold their usernames, so step 6 moves such a row to the new
  peer and enables it rather than inserting one.

**5. Directory** (`S`, done on the `federation` branch: `src/federation/directory.ts`)

- `GET /federation/v1/users`, signed: `[{username, author_name, author_email}]` of every
  active local user (`localDirectory`), never a remote or disabled one.
- `GET /peers/users`, for any logged-in local user (`403` for a remote user):
  `{users: [{address: 'name@server', author_name}], unreachable: [server names]}`, merged
  from all active peers by `Directory`, fetched at most once a minute per peer; a failed
  fetch is not cached. A peer's list is checked entry by entry and cut at 10,000.
- The plugin's `ShareModal` takes `users` as a `<datalist>` on the recipient field; the
  dialog opens without them when the service has no such endpoint or no peers. Sharing
  with `name@server` is refused (`user_not_found`) until step 6.

**6. Offering a share to a remote user** (`M`, done on the `federation` branch: `src/federation/shares.ts`, `test/federation-shares.test.ts` with `test/two-services.ts`)

- `POST /shares` accepts a recipient `name@server` (`parseAddress`): the active peer by
  server name, the user in its directory (`Directory.users`, so cached for a minute);
  `remoteRecipient` creates or refreshes the remote `users` row, moving one left from an
  ended peering to the new peer, and its hidden vault (`HIDDEN_VAULT`). The share is
  created as today, then `POST /federation/v1/offers` with `{share_id, recipient,
  shared_by, folder_name, mode}` (`sendOffer`); when that fails the share is deleted
  again and the owner gets the `502`.
- The home service stores a `remote_offers` row (`receiveOffer`; repeated, it only updates
  the mode) and lists it in `/me` as **`remote_offers`**, not `shares_offered`:
  `{id, shared_by: 'marcel@marcels-server', folder_name, mode, state, service: {id, name,
  url}}`, whose `id` is the offer's. In `shares_offered` an offer's id would clash with a
  local share's, and plugins before federation would mount the wrong share.
- `PATCH` and `DELETE /shares/{id}` send `POST /federation/v1/offers/{share_id}` with
  `{mode, revoked}` (`sendOfferChange`), best effort: access is checked at the owning
  service, so a home service that missed it only lists the share a while longer.

**7. Mounting at home** (`M`, done on the `federation` branch)

- `POST /offers/{id}/mounts` with `{vault_id, name}`: the name checks of a share mount
  (`checkMountName`), then `POST /federation/v1/shares/{share_id}/accept` with
  `{recipient}`; the owning service mounts the share once into the remote user's hidden
  vault, named `share-<id>`, makes it `active` and answers `{mount_id, mode}`. A share
  ended there answers `410`, and the offer ends at home too.
- `DELETE /offers/{id}` leaves: the offer ends at home, and `POST
  /federation/v1/shares/{share_id}/leave` revokes the share at the owning service; answers
  `{owner_told}`. `DELETE /mounts/{id}` of a remote mount only removes the mount, as for a
  share mount; the offer stays and can be added again.
- `/me` lists a remote mount as `{id, kind: 'remote', name, mode, shared_by, repo_id: null,
  share_id: null, state, service: {id, name, url}, remote_mount_id, offer_id}`; `state` is
  `revoked` once the offer or the peering ended. `PATCH /mounts/{id}` renames it at home.
  `MountKind` has `remote`; plugins before federation ignore such mounts.

**8. Remote sessions** (`M`, done on the `federation` branch: `src/federation/sessions.ts`)

- Home: `POST /peers/{id}/assertion` for a logged-in local user answers `{assertion,
  expires_at}`: `base64url(json) + '.' + base64url(signature)`, json `{iss, aud, sub, iat,
  exp: iat + 60, jti}`. A remote user gets none (`403`).
- Owning: `POST /federation/v1/session` (unsigned; the assertion is the proof) with
  `{assertion, device_name}` (`redeemAssertion`): signed by the active peer `iss`, `aud` the
  own name, within 60 s of `exp` and `iat` either way for the clocks, `jti` unused
  (`assertion_uses`, keyed by peer and jti); the user `sub@iss` or `403 nothing_shared`.
  Answers `{token, username, vault_id}`, `vault_id` being the hidden vault, for `heads`.
  Refusals are `401 bad_assertion`. `createSession` in `session.ts` is shared with
  `/login`.
- A remote user's session reaches only `REMOTE_USER_ROUTES` in `app.ts`: `GET /me`,
  `POST /logout`, heads, and tree, blob, changes, commit, save and live of a mount; `403`
  for anything else. `/live` and `/events` take its token like any other.
- Sessions end with the last share to the user (`endIdleRemoteSessions`, on stop and on
  leave), with the peering, and when the home service disables the account: the admin's
  disable sends `POST /federation/v1/users/{name}/disabled` to every active peer
  (`tellPeersDisabled`), which deletes that user's sessions and closes their sockets.

**9. The plugin with several services** (`L`, done on the `federation` branch: `src/services.ts`, `src/live/managers.ts`, `test/federation.test.ts`; not yet tried in Obsidian)

- Settings: `remoteSessions: Record<serverName, {url, token, vaultId, username}>`, beside
  `token`; cleared on logout (each one logged out at its service first), on a new login and
  when the home session ends.
- `ApiClient.renew`: with none or on a `401`, a new session, and the request once more.
  `Services` gives each peer service a client whose `renew` gets an assertion from home
  (`POST /peers/{id}/assertion`) and trades it there (`POST /federation/v1/session`); one
  renewal per service at a time.
- Every mount keeps its id at home on the device, sync state included. `Services` is the
  `SyncApi` of the one `SyncEngine`: it routes a remote mount's tree, blob and changes, and
  save and live, to its service with `remote_mount_id`, and answers `410` for a remote
  mount whose offer or peering ended, so the folder leaves the device as a gone share's
  does. `mountContexts` treats remote mounts as share mounts. `SyncEngine` is unchanged.
- `Services.heads` merges home's heads with each peer's for its remote mounts, mapped to
  home ids; automatic sync, the unsaved count and Save use it.
- `LiveManagers`: one `LiveManager`, so one WebSocket, per service ('' for home). The
  cursor of a remote user reads `jenny@jennys-server`, in her home colour.
- An `EventsClient` per peer service with remote mounts, started once there is a session
  and restarted on each renewal; its mount ids are mapped to home ids. Automatic sync
  relies on events only while every events socket is up.
- **Add a folder shared with you** and **Manage shares** list remote offers too, and add
  or leave them through `/offers`. Notices name the folder and its owner, never a URL.

**10. Tests and dev setup** (`M`, done on the `federation` branch)

- `packages/service/test/two-services.ts` starts whole services, live and events
  included, each on its own port in one process, and peers them. With it,
  `test/federation-shares.test.ts` covers offers, mounts, stopping, leaving, sessions
  and their ends, and `packages/plugin/test/federation.test.ts` two devices: a sync both
  ways, Save with the recipient as author, a renewed session, events, live editing across,
  and revocation. Peering and ending it are in `test/federation.test.ts`.
- `scripts/dev/server.sh` takes `PORT`, `VAULT_COLAB_DATA_DIR` and
  `VAULT_COLAB_SERVER_NAME` from the environment. `npm run dev:federation`
  (`scripts/dev/federation.sh`) starts `alices-server` on 8788 and `bobs-server` on 8789
  with their data in `dev/federation/`; `npm run dev:setup:federation` gives Alice a vault
  on one and Bob on the other, and peers the two. The walkthrough is in the README.
- Not done: two containers, or two machines such as fiddler and this Mac.

## Order and checks

Steps 1 to 3 have no visible effect and can land one by one. Steps 4 to 8 are service-only
and each is checked through its API tests. Step 9 is checked in the dev setup of step 10 in
Obsidian: Bob, on the second service, logs in there only and edits Alice's shared folder
live, and her save commits it with Bob as author.
