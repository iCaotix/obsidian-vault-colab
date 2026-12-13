# Obsidian Vault Colab

Keeps Obsidian vaults in Git repos on any host and lets users share single
folders with each other. The design is in [docs/design.md](docs/design.md), and
what users of the plugin need to know is in [docs/user-guide.md](docs/user-guide.md).

This is the proof of concept: milestones 1 to 5 of the design doc. What is still
missing is in [TODO.md](TODO.md).

## Layout

| Package | What it is |
| --- | --- |
| [packages/shared](packages/shared) | Code both sides use: Git blob hashing, path rules, the sync classification table, the API types |
| [packages/service](packages/service) | The Vault Colab service: Hono on Node.js, SQLite through `node:sqlite`, `git` for every repo operation |
| [packages/plugin](packages/plugin) | The Obsidian plugin: an Obsidian-free sync engine in `src/sync/`, the Obsidian shell in `src/main.ts` and `src/obsidian/`, and its texts in English and German in `src/i18n/`, where a new text gets a key in both `en.ts` and `de.ts` |

Node 24.15 or newer runs the service's TypeScript directly, so the service has no
build step. The plugin is bundled with esbuild.

## Commands

```sh
npm install
npm test                 # unit, API and end-to-end sync tests
npm run typecheck
npm run check            # Biome: formatting and lint
npm run fix              # Biome: apply formatting and safe fixes
npm run build:plugin     # packages/plugin/dist/: main.js, manifest.json and styles.css
```

There is no CI. Run `npm run typecheck`, `npm test` and `npm run check` before
pushing. Biome's settings are in [biome.json](biome.json); it leaves Markdown alone.

The Git spike from milestone 1 runs against a throwaway Gitea container on
loopback ports and removes it afterwards (needs Docker):

```sh
packages/service/scripts/spike-gitea.sh
```

## Dependencies

Few, on purpose: Hono and zod in the service, `node-diff3` in the plugin, and
Node's built-ins (`node:sqlite`, `crypto.argon2`, WebCrypto) for the rest. Some
things are hand-written although a library exists, because the library would
not fit better:

- **Git** runs as the `git` command, not through a library such as
  isomorphic-git, for SSH, pack performance and the host's own Git behaviour.
- **Deploy keys** come from `ssh-keygen`: Node can make Ed25519 keys, but not
  write them in OpenSSH's private key format.
- **Rate limits** are token buckets with `Retry-After` per user and category;
  `hono-rate-limiter` counts in fixed windows.
- **The per-repo lock and the subtree cache** are a few lines each;
  `async-mutex` has no lock per key, and `lru-cache` would add a dependency for
  a map of 200 entries.
- **Path checks** are the core of the access rules, and stay in our own code
  where every rule is visible and tested.

## Running the service locally

```sh
cd packages/service
VAULT_COLAB_MASTER_KEY="$(openssl rand -base64 32)" \
VAULT_COLAB_ADMIN_PASSWORD='choose-one' \
VAULT_COLAB_PUBLIC_HOST=localhost \
VAULT_COLAB_DATA_DIR=./data \
PORT=8080 \
  npm start
```

The first start creates the user `admin`. Keep the master key: it encrypts
every repo credential, and a new key makes them unreadable.

**Backups.** Back up `<data dir>/backup/vault-colab.sqlite`, not the live
database: the service writes that consistent snapshot at startup and every hour,
and `node src/backup.ts` (in a container: `docker exec <container> node
src/backup.ts`) writes one at once. `clones/` holds each repo's working copy, the changes synced but not saved, and the service pushes it to the repo's host as `refs/vault-colab/work` within 5 minutes of a change, so `clones/` needs no backup of its own. The master key
belongs in a separate safe place: a restored database without it is useless.

| Variable | Default | Meaning |
| --- | --- | --- |
| `VAULT_COLAB_MASTER_KEY` | none, required | Base64 of 32 random bytes |
| `VAULT_COLAB_ADMIN_PASSWORD` | none | Creates `admin` when the database has no users |
| `VAULT_COLAB_DATA_DIR` | `./data` | SQLite database and the bare clones |
| `VAULT_COLAB_PUBLIC_HOST` | `localhost` | Used in noreply addresses and the committer email |
| `VAULT_COLAB_SERVER_NAME` | the public host | The name peers know this service by, as in `jenny@jennys-server`: lower-case letters, digits, dots and dashes, no domain needed. Fixed while the service has peers: it refuses to start with a new one (federation, not built yet beyond peering) |
| `VAULT_COLAB_PUBLIC_URL` | `https://` and the public host; `http://localhost:<PORT>` for `localhost` | Where peers reach this service: scheme, host and port, no path (federation) |
| `VAULT_COLAB_FETCH_INTERVAL_MS` | `60000` | Minimum time between fetches of one repo for reads; a save always fetches |
| `VAULT_COLAB_WORK_BACKUP_MS` | `300000` | Longest time after a change before the working copy goes to the repo's host as its backup; `0` turns it off |
| `VAULT_COLAB_AUTOSAVE_HOUR` | `3` | Hour, service time, of the nightly save of unsaved changes, for repos whose owners left it at night (the default); `off` turns it off |
| `VAULT_COLAB_BACKUP_INTERVAL_MS` | `3600000` | Time between database snapshots for backups; `0` turns them off |
| `VAULT_COLAB_MAX_FILE_MB` | `25` | Largest file the service accepts, in MiB (1 to 2048); the plugin skips larger ones with a notice. Files over 1 MiB stream to disk and through git, so the service's memory does not grow with this; each device holds a file whole while it sends or receives it. **Leave it at 25 where phones or tablets sync with plugin 0.9.0 or older:** with more, Obsidian runs out of memory there and closes, again at every start; started offline, it lets you set **Largest file this device syncs**. Since 0.10.0 the plugin sends and downloads in pieces: 250 MiB went from an Android phone to a Mac and an iPad, and 100 MiB to the phone; nothing larger is tried on them ([what is left to try](docs/large-files-plan.md#order-sizes-and-checks)) |
| `VAULT_COLAB_TRUST_PROXY` | unset | `1` behind a reverse proxy such as Caddy: the login limit per client address then uses the last `X-Forwarded-For` entry |
| `VAULT_COLAB_PRIVATE_GIT_HOSTS` | unset | Git hosts on private addresses that repos may use, such as a Gitea on the LAN: host names, addresses or subnets, separated by commas (`git.lan,192.168.1.0/24`). Any other private address is refused as a repo's host |
| `PORT` | `8080` | HTTP port |

The admin page is at `/admin` (for the dev server, `http://localhost:8787/admin`): accounts, which the admin can create there and hand over as a setup link with a QR code and a welcome sheet to print; their vaults and repos, set up there too; invites, sessions, the service's status, an overview of shares, and the activity log.

## Releasing the plugin

Releases are built on GitHub, where Gitea push-mirrors this repo, so that
devices can install and update the plugin with
[BRAT](https://github.com/TfTHacker/obsidian42-brat).

1. Raise `version` in [packages/plugin/manifest.json](packages/plugin/manifest.json)
   and commit.
2. Tag the commit `plugin-<version>` and push the tag to Gitea. The mirror
   carries it to GitHub.
3. [release.yml](.github/workflows/release.yml) checks that the tag matches
   the manifest, runs the checks and tests, builds with
   `npm run release:plugin`, and creates a **draft** release with `main.js`,
   `manifest.json` and `styles.css`.
4. Publish the draft on GitHub. BRAT does not see drafts.

To install, add the beta plugin `iCaotix/obsidian-vault-colab` in BRAT. BRAT
reads the version from the tag and ignores the `plugin-` prefix. To pin a
version, give the whole tag, for example `plugin-0.1.0`. To install by hand,
copy the release's three files into `<vault>/.obsidian/plugins/vault-colab/`.
The plugin's files sync like any other, so the other devices of a vault get
updates at their next sync.

`npm run release:plugin` builds the same files locally, into
`packages/plugin/dist/`.

## Running in a container

The [Dockerfile](Dockerfile) builds the service's image: Node 24.22.3 on Debian
trixie, pinned by tag and digest, with `git` and `openssh-client`. It runs as
the user `node`, keeps its data in the volume `/data`, listens on 8080 and
checks itself on `/healthz`. The variables are the ones in the table above.

```sh
export VAULT_COLAB_MASTER_KEY="$(openssl rand -base64 32)"   # keep it
VAULT_COLAB_ADMIN_PASSWORD='choose-one' docker compose up --build
```

[compose.yaml](compose.yaml) serves it on `http://localhost:8080` with a named
volume. `npm run docker:smoke` builds the image, starts it, runs one commit
through `git` inside it, stops it and removes everything again.

## End-to-end test in Obsidian

Everything runs on this machine: the service, two local bare repos as the Git
hosts, and two test vaults, Alice and Bob, with the plugin installed. All of it
lives in `dev/`, which Git ignores.

After a change that users can see, try it here before it counts as done, with
the steps it touches: Obsidian's file functions differ from Node's, and the
automated tests run against a stand-in for them.

```sh
npm run dev:server      # terminal 1: the service on http://localhost:8787, admin / admin-password
npm run dev:setup       # terminal 2: build the plugin, create repos, vaults and accounts
```

In Obsidian, **Open folder as vault** on `dev/vaults/Alice`, and again on
`dev/vaults/Bob`, each in its own window. Trust the author when asked, so the
plugin loads. The commands are in the command palette under *Vault Colab*.

To keep the test vaults out of your own Obsidian, which may stay open, start a
second one with a profile of its own:

```sh
/Applications/Obsidian.app/Contents/MacOS/Obsidian --user-data-dir=/tmp/obsidian-dev
```

Paste setup links under **Log in** there. Opened as a link, `obsidian://…` goes
to your own Obsidian.

| Step | In | Do | Expect |
| --- | --- | --- | --- |
| 1 | Alice | **Log in** as `alice` / `alice-password`, use the vault *Alice* | Status bar: not synced yet |
| 2 | Alice | Wait a few seconds, then **Save** (or the ribbon icon) | Status bar: synced, then `N unsaved` until the save; `dev/remotes/alice.git` holds the notes and `.obsidian/`, never `plugins/vault-colab/data.json` or `workspace.json` |
| 3 | Alice | Right-click `Projects/Trip`, **Share folder…** to `bob` (suggested as you type), can edit | Notice: shared; `Trip` has a share icon in the file explorer |
| 4 | Bob | **Log in** as `bob` / `bob-password`, use the vault *Bob* | |
| 5 | Bob | **Add a folder shared with you**, keep the name *Trip* | `Trip/` appears with Packing.md and Route.md, and a people icon; `Private/` does not |
| 6 | Bob | Edit `Trip/Packing.md` (in a second editor tab closed again, so it is not live), add an image to `Trip/` | |
| 7 | Alice | Wait a few seconds | Bob's edit and image in `Projects/Trip/`, with nobody running a command; nothing new in `dev/remotes/alice.git` until someone saves |
| 7a | Bob | **Save** | One commit in Alice's repo by Bob |
| 8 | both | Turn **Automatic sync** off; edit different lines of one note, **Sync now** Alice, then Bob | Bob's sync merges both edits |
| 9 | both | Edit the same line, **Sync now** Alice, then Bob; turn **Automatic sync** on again | A `(conflict … bob)` copy next to the note, in both vaults after the next sync |
| 9a | Bob | **Show conflicts**, choose a version for each change, **Done** | The note has the chosen text and opens in the view's place; the copy is gone, in both vaults after the next sync |
| 10 | Bob | Rename the `Trip` folder | The mount follows the new name; nothing changes in Alice's repo |
| 11 | Alice | Rename `Projects/Trip` | Refused with a notice: unshare first |
| 12 | Alice | **Manage shares** opens the settings; under *Shared by you*, set Bob to *Read only*; then Bob edits and syncs | Bob's notice: changes in read-only folders were not uploaded |
| 13 | Alice | Right-click `Projects/Trip`, **Stop sharing…**; then Bob syncs | Bob's shared folder is removed, or kept as `… (unshared)` if it had unsynced edits |

**Live editing.** Run these between steps 11 and 12, while the share is active
and editable. A note is live while it is open in an editor; the status bar
says so.

| Step | In | Do | Expect |
| --- | --- | --- | --- |
| L1 | both | Open `Projects/Trip/Packing.md` (Alice) and `Trip/Packing.md` (Bob) | Status bar: `● Live with bob` and `● Live with alice` |
| L2 | both | Type in the note, Alice more than Bob | Each sees the other's text, and the other's cursor with their name, which never ends up in the text. Nothing in Alice's repo until **Save**: then one commit by Alice, with `Co-authored-by: Bob` |
| L3 | Alice | Cmd+Z, and **Edit → Undo** | Only Alice's own edits go; Bob's stay |
| L4 | Alice | **Manage shares**, set Bob to *Read only*; then to *Can edit* | Bob's status says `read only` and his editor takes no input; then editable again |
| L5 | Bob | Open `Trip/Route.md` in the same tab | The tab follows: Route is live, Packing is left as it was |
| L6 | — | Stop the service (Ctrl+C in terminal 1); Bob types a line; start the service again | Within a minute both are live again, Bob's line in both windows, and once in the repo after **Save** |
| L7 | both | **Sync now** while the note is live, then **Save** | No conflict copy, and one commit of the note |

To see who wrote what in Alice's repo:

```sh
git -C dev/remotes/alice.git log --format='%h %an (committed by %cn): %s'
```

`npm run dev:setup:manual` sets up only the repos and the vault folders and
prints two invite codes. Then try the flows the quick setup skips: **Log in**
with *I have an invite* to create the account, and **Connect this vault's
repo** with *Local path, no credential* and the printed repo path. The admin
can create more invites with **Create an invite (admin)**.

After changing the plugin, `npm run dev:plugin` rebuilds it and copies it into
both vaults; reload Obsidian (Cmd+R) in each. `npm run dev:reset` deletes
`dev/` after you stop the server.

### Federation: two services

Since plugin 0.3.1. Alice logs in at `alices-server`,
Bob at `bobs-server`, and the two services are peers. Everything lives in
`dev/federation/`.

```sh
npm run dev:federation        # terminal 1: alices-server on :8788 and bobs-server on :8789
npm run dev:setup:federation  # terminal 2: build the plugin, accounts, repos, vaults; peer the services
```

Open `dev/federation/vaults/Alice` and `dev/federation/vaults/Bob` in Obsidian,
each logged in at its own service.

| Step | In | Do | Expect |
| --- | --- | --- | --- |
| F1 | Alice | **Log in**, wait for the first sync, then **Share folder…** on `Projects/Trip` to `bob@bobs-server` (suggested as you type) | Notice: shared |
| F2 | Bob | **Add a folder shared with you** | *Trip from alice@alices-server*; adding it brings `Trip/` with its notes. Bob never logs in at alices-server |
| F3 | both | Open `Trip/Packing.md` (Bob) and `Projects/Trip/Packing.md` (Alice), type | Live both ways; Alice sees `bob@bobs-server` at his cursor |
| F4 | Bob | Add an image to `Trip/`, wait | It reaches Alice by itself; her **Save** commits it with Bob as author |
| F5 | Alice | **Manage shares**, set Bob to *Read only*, then *Stop sharing* | Bob's editor turns read only; at his next sync `Trip/` leaves his vault |
| F6 | admin | In either admin page, **End** the peering | Every share across it stops; Bob's folders from Alice leave his vault |

`node scripts/dev/setup.ts --federation --plugin` copies a rebuilt plugin into
these two vaults.

**In containers.** The same with two containers from the Dockerfile, as in
production. Each tells its peer and the devices `http://host.docker.internal:<port>`,
which containers resolve to this Mac; the Mac itself does not, so Obsidian gets
that name mapped to 127.0.0.1 when it starts:

```sh
scripts/dev/containers.sh                   # build, then alices-server on :18788 and bobs-server on :18789
node scripts/dev/setup.ts --containers      # vaults in dev/containers/vaults, services peered
/Applications/Obsidian.app/Contents/MacOS/Obsidian --user-data-dir=/tmp/obsidian-containers \
  '--host-resolver-rules=MAP host.docker.internal 127.0.0.1'
scripts/dev/containers.sh down              # afterwards: both containers and their volumes go
```

The separate `--user-data-dir` keeps this Obsidian apart from your own; open the
two vaults in it and follow F1 to F6.

## License

[AGPL-3.0](LICENSE). Anyone who runs a modified service for others has to offer
its users the source of that version.
