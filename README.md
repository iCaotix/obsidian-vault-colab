# Obsidian Vault Colab

Vault Colab keeps Obsidian vaults in Git repos on all types of Git host. Users can share
single folders with each other. The design is in [docs/design.md](docs/design.md). The guide
for users of the plugin is in [docs/user-guide.md](docs/user-guide.md).

This is the proof of concept: milestones 1 to 5 of the design doc. The missing parts are in
[TODO.md](TODO.md).

## Layout

| Package | Contents |
| --- | --- |
| [packages/shared](packages/shared) | The code that the plugin and the service both use: the Git blob hash, the path rules, the sync classification table and the API types |
| [packages/service](packages/service) | The Vault Colab service. It uses Hono on Node.js, SQLite through `node:sqlite`, and `git` for all repo operations |
| [packages/plugin](packages/plugin) | The Obsidian plugin. The sync engine in `src/sync/` does not use Obsidian. The Obsidian part is in `src/main.ts` and `src/obsidian/`. The texts in English and German are in `src/i18n/`. For a new text, add a key to `en.ts` and to `de.ts` |

Node 24.15 or newer runs the TypeScript of the service directly. Thus the service has no
build step. esbuild bundles the plugin.

## Commands

```sh
npm install
npm test                 # unit, API and end-to-end sync tests
npm run typecheck
npm run check            # Biome: format and lint
npm run fix              # Biome: apply the format and the safe fixes
npm run build:plugin     # packages/plugin/dist/: main.js, manifest.json and styles.css
```

There is no CI. Before you push, run `npm run typecheck`, `npm test` and `npm run check`. The
settings of Biome are in [biome.json](biome.json). Biome does not change Markdown files.

The Git spike from milestone 1 runs against a temporary Gitea container on loopback ports. It
removes the container after the test. Docker must be installed.

```sh
packages/service/scripts/spike-gitea.sh
```

## Dependencies

There are only a small number of dependencies. The service uses Hono and zod. The plugin uses
`node-diff3`. For the other functions, the code uses the built-in modules of Node
(`node:sqlite`, `crypto.argon2`, WebCrypto). Some parts are custom code although a library
exists, because the library is not better for this use:

- **Git** runs as the `git` command, and not through a library such as isomorphic-git. The
  reasons are SSH, the speed of packs, and the Git functions of the host.
- **Deploy keys** come from `ssh-keygen`. Node can make Ed25519 keys, but it cannot write them
  in the private key format of OpenSSH.
- **Rate limits** are token buckets with `Retry-After` for each user and category.
  `hono-rate-limiter` counts in fixed windows.
- **The lock for each repo and the subtree cache** are some lines of code each. `async-mutex`
  has no lock for each key. `lru-cache` adds a dependency for a map of 200 entries.
- **Path checks** are the most important part of the access rules. They stay in our own code,
  where all the rules are visible and have tests.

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

The first start makes the user `admin`.

CAUTION: Store the master key in a safe place. It encrypts all the repo credentials. With a
different key, the service cannot read them.

**Backups.** Back up `<data dir>/backup/vault-colab.sqlite`. Do not back up the live database.
The service writes this consistent snapshot when it starts and then each hour. To write a
snapshot immediately, run `node src/backup.ts`. In a container, run `docker exec <container>
node src/backup.ts`.

A backup of `clones/` is not necessary. This folder contains the working copy of each repo,
with the changes that are synced but not saved. The service pushes the working copy to the
host of the repo as `refs/vault-colab/work`, less than 5 minutes after a change.

Store the master key in a different safe place. Without the key, you cannot use a restored
database.

| Variable | Default | Function |
| --- | --- | --- |
| `VAULT_COLAB_MASTER_KEY` | none, necessary | Base64 of 32 random bytes |
| `VAULT_COLAB_ADMIN_PASSWORD` | none | Makes `admin` when the database has no users |
| `VAULT_COLAB_DATA_DIR` | `./data` | The folder for the SQLite database and the bare clones |
| `VAULT_COLAB_PUBLIC_HOST` | `localhost` | The host in noreply addresses and in the email address of the committer |
| `VAULT_COLAB_SERVER_NAME` | the public host | The name that peers use for this service, as in `jenny@jennys-server`. It contains lower-case letters, digits, dots and dashes. A domain is not necessary. You cannot change the name while the service has peers, because the service does not start with a new name (federation, of which only the peering is available) |
| `VAULT_COLAB_PUBLIC_URL` | `https://` and the public host. `http://localhost:<PORT>` for `localhost` | The address at which peers connect to this service: scheme, host and port, without a path (federation) |
| `VAULT_COLAB_FETCH_INTERVAL_MS` | `60000` | The minimum time between fetches of one repo for reads. A save always fetches |
| `VAULT_COLAB_WORK_BACKUP_MS` | `300000` | The maximum time after a change before the service pushes the working copy to the host of the repo as its backup. `0` stops this |
| `VAULT_COLAB_AUTOSAVE_HOUR` | `3` | The hour of the automatic save at night, in the time zone of the service. It applies to repos with the setting for each night (the default). `off` stops it |
| `VAULT_COLAB_BACKUP_INTERVAL_MS` | `3600000` | The time between database snapshots for backups. `0` stops them |
| `VAULT_COLAB_MAX_FILE_MB` | `25` | The largest file that the service accepts, in MiB (1 to 2048). The plugin skips larger files and shows a notice. Files larger than 1 MiB stream to the disk and through git. Thus the memory of the service does not increase with this value. Each device has a full file in memory while it sends or receives the file. **Do not change the value 25 if phones or tablets sync with plugin 0.9.0 or older.** With a larger value, Obsidian uses all the memory there and closes, again at each start. If you start it offline, you can set **Largest file this device syncs**. From version 0.10.0, the plugin sends and downloads in pieces. In a test, 250 MiB went from an Android phone to a Mac and an iPad, and 100 MiB went to the phone. There were no tests with larger files on these devices ([the remaining tests](docs/large-files-plan.md#order-sizes-and-checks)) |
| `VAULT_COLAB_TRUST_PROXY` | not set | Set this to `1` behind a reverse proxy, for example Caddy. The login limit for each client address then uses the last `X-Forwarded-For` entry |
| `VAULT_COLAB_PRIVATE_GIT_HOSTS` | not set | Git hosts on private addresses that repos can use, for example a Gitea on the LAN. Enter host names, addresses or subnets with commas between them (`git.lan,192.168.1.0/24`). The service rejects all other private addresses as the host of a repo |
| `PORT` | `8080` | The HTTP port |

The admin page is at `/admin`. For the dev server, this is `http://localhost:8787/admin`. It
has these functions:

- Accounts. The admin can make an account and give its user a setup link with a QR code, and a
  welcome sheet to print.
- The vaults and the repos of the accounts. The admin can also set them up there.
- Invites, sessions, the status of the service, an overview of shares, and the activity log.

## Releasing the plugin

GitHub builds the releases. A push mirror copies this repo from Gitea to GitHub. Thus devices
can install and update the plugin with [BRAT](https://github.com/TfTHacker/obsidian42-brat).

1. Increase `version` in [packages/plugin/manifest.json](packages/plugin/manifest.json) and
   commit the file.
2. Add the tag `plugin-<version>` to the commit. Push the tag to Gitea. The mirror copies it
   to GitHub.
3. Wait until [release.yml](.github/workflows/release.yml) is complete. It compares the tag
   with the manifest, runs the checks and the tests, and builds with `npm run release:plugin`.
   Then it makes a **draft** release with `main.js`, `manifest.json` and `styles.css`.
4. Publish the draft on GitHub. BRAT does not find drafts.

To install the plugin, add the beta plugin `iCaotix/obsidian-vault-colab` in BRAT. BRAT reads
the version from the tag and ignores the prefix `plugin-`. To stay on one version, enter the
full tag, for example `plugin-0.1.0`. To install the plugin manually, copy the three files of
the release into `<vault>/.obsidian/plugins/vault-colab/`. The files of the plugin sync as all
other files do. Thus the other devices of a vault get an update at their next sync.

`npm run release:plugin` builds the same files locally, in `packages/plugin/dist/`.

## Running in a container

The [Dockerfile](Dockerfile) builds the image of the service. It uses Node 24.22.3 on Debian
trixie, with a fixed tag and digest, and contains `git` and `openssh-client`. The container
runs as the user `node` and keeps its data in the volume `/data`. It listens on port 8080 and
does a health check on `/healthz`. The variables are the same as in the table above.

```sh
export VAULT_COLAB_MASTER_KEY="$(openssl rand -base64 32)"   # store it in a safe place
VAULT_COLAB_ADMIN_PASSWORD='choose-one' docker compose up --build
```

[compose.yaml](compose.yaml) makes the service available on `http://localhost:8080`, with a
named volume. `npm run docker:smoke` builds the image and starts it. Then it does one commit
through `git` in the container, stops the container, and removes all of it.

## End-to-end test in Obsidian

All the parts of this test run on this computer: the service, two local bare repos as the Git
hosts, and two test vaults with the plugin. The vaults belong to Alice and Bob. All the files
are in `dev/`, which Git ignores.

After a change that users can see, do the applicable steps here. The change is complete only
after this test. The file functions of Obsidian are different from those of Node, and the
automatic tests use a replacement for them.

```sh
npm run dev:server      # terminal 1: the service on http://localhost:8787, admin / admin-password
npm run dev:setup       # terminal 2: builds the plugin, makes the repos, vaults and accounts
```

In Obsidian, use **Open folder as vault** for `dev/vaults/Alice` and for `dev/vaults/Bob`. Each
vault opens in its own window. When Obsidian asks, trust the author. The plugin then loads. The
commands are in the command palette under *Vault Colab*.

You can keep the test vaults out of your own Obsidian, which can stay open. To do this, start a
second Obsidian with its own profile:

```sh
/Applications/Obsidian.app/Contents/MacOS/Obsidian --user-data-dir=/tmp/obsidian-dev
```

In the second Obsidian, paste setup links under **Log in**. If you open an `obsidian://…` link,
it goes to your own Obsidian.

| Step | In | Do | Result |
| --- | --- | --- | --- |
| 1 | Alice | **Log in** as `alice` / `alice-password`, and use the vault *Alice* | The status bar shows: not synced yet |
| 2 | Alice | Wait some seconds. Then use **Save** (or the ribbon icon) | The status bar shows: synced, and `N unsaved` until the save. `dev/remotes/alice.git` contains the notes and `.obsidian/`. It never contains `plugins/vault-colab/data.json` or `workspace.json` |
| 3 | Alice | Right-click `Projects/Trip`. Use **Share folder…** with `bob` (the dialog suggests the name while you type), can edit | A notice tells that the folder is shared. `Trip` has a share icon in the file explorer |
| 4 | Bob | **Log in** as `bob` / `bob-password`, and use the vault *Bob* | |
| 5 | Bob | Use **Add a folder shared with you**, and keep the name *Trip* | `Trip/` shows with Packing.md and Route.md, and an icon with two people. `Private/` does not show |
| 6 | Bob | Edit `Trip/Packing.md` in a second editor tab and close the tab. Thus the note is not live. Add an image to `Trip/` | |
| 7 | Alice | Wait some seconds | The edit and the image of Bob are in `Projects/Trip/`, and no user ran a command. There is nothing new in `dev/remotes/alice.git` until a user saves |
| 7a | Bob | Use **Save** | There is one commit by Bob in the repo of Alice |
| 8 | the two vaults | Set **Automatic sync** to off. Edit different lines of one note. Use **Sync now** in Alice, then in Bob | The sync of Bob merges the two edits |
| 9 | the two vaults | Edit the same line. Use **Sync now** in Alice, then in Bob. Set **Automatic sync** to on again | There is a `(conflict … bob)` copy in the folder of the note. After the next sync, it is in the two vaults |
| 9a | Bob | Use **Show conflicts**, select a version for each change, and click **Done** | The note contains the selected text and opens in the position of the view. The copy goes away, after the next sync in the two vaults |
| 10 | Bob | Rename the folder `Trip` | The mount gets the new name. Nothing changes in the repo of Alice |
| 11 | Alice | Rename `Projects/Trip` | The plugin rejects this and shows a notice: stop the share first |
| 12 | Alice | **Manage shares** opens the settings. Under *Shared by you*, set Bob to *Read only*. Then Bob edits and syncs | The notice of Bob shows that changes in read-only folders are not uploaded |
| 13 | Alice | Right-click `Projects/Trip` and use **Stop sharing…**. Then Bob syncs | The shared folder of Bob goes away. If it had edits that were not synced, it stays as `… (unshared)` |

**Live editing.** Do these steps between steps 11 and 12, while the share is active and
editable. A note is live while it is open in an editor. The status bar shows this.

| Step | In | Do | Result |
| --- | --- | --- | --- |
| L1 | the two vaults | Open `Projects/Trip/Packing.md` (Alice) and `Trip/Packing.md` (Bob) | The status bars show `● Live with bob` and `● Live with alice` |
| L2 | the two vaults | Type in the note. Alice types more than Bob | Each person sees the text of the other, and the other cursor with its name. The name never goes into the text. Nothing is in the repo of Alice until **Save**. Then there is one commit by Alice, with `Co-authored-by: Bob` |
| L3 | Alice | Use Cmd+Z, and **Edit → Undo** | Only the edits of Alice go away. The edits of Bob stay |
| L4 | Alice | In **Manage shares**, set Bob to *Read only*, then to *Can edit* | The status of Bob shows `read only`, and his editor accepts no input. Then he can edit again |
| L5 | Bob | Open `Trip/Route.md` in the same tab | The tab follows the file. Route is live, and Packing does not change |
| L6 | — | Stop the service (Ctrl+C in terminal 1). Bob types a line. Start the service again | In less than one minute, the two vaults are live again. The line of Bob is in the two windows. After **Save**, it is in the repo one time |
| L7 | the two vaults | Use **Sync now** while the note is live, then **Save** | There is no conflict copy, and there is one commit of the note |

To see the author of each commit in the repo of Alice, run this command:

```sh
git -C dev/remotes/alice.git log --format='%h %an (committed by %cn): %s'
```

`npm run dev:setup:manual` makes only the repos and the vault folders, and shows two invite
codes. Use it to test the steps that the quick setup does automatically:

1. Use **Log in** with *I have an invite* to create the account.
2. Use **Connect this vault's repo** with *Local path, no credential* and the repo path from
   the output.

The admin can make more invites with **Create an invite (admin)**.

After you change the plugin, run `npm run dev:plugin`. It builds the plugin and copies it into
the two vaults. Then reload Obsidian (Cmd+R) in each vault. To delete `dev/`, stop the server
and run `npm run dev:reset`.

### Federation: two services

This is available from plugin 0.3.1. Alice logs in at `alices-server` and Bob logs in at
`bobs-server`. The two services are peers. All the files are in `dev/federation/`.

```sh
npm run dev:federation        # terminal 1: alices-server on :8788 and bobs-server on :8789
npm run dev:setup:federation  # terminal 2: builds the plugin, makes accounts, repos, vaults and the peering
```

Open `dev/federation/vaults/Alice` and `dev/federation/vaults/Bob` in Obsidian. Each person logs
in at their own service.

| Step | In | Do | Result |
| --- | --- | --- | --- |
| F1 | Alice | **Log in** and wait for the first sync. Then use **Share folder…** for `Projects/Trip` with `bob@bobs-server` (the dialog suggests the name while you type) | A notice tells that the folder is shared |
| F2 | Bob | Use **Add a folder shared with you** | The dialog shows *Trip from alice@alices-server*. When Bob adds it, `Trip/` comes with its notes. Bob never logs in at alices-server |
| F3 | the two vaults | Open `Trip/Packing.md` (Bob) and `Projects/Trip/Packing.md` (Alice), and type | The note is live in the two directions. Alice sees `bob@bobs-server` at his cursor |
| F4 | Bob | Add an image to `Trip/` and wait | The image goes to Alice automatically. Her **Save** commits it with Bob as the author |
| F5 | Alice | In **Manage shares**, set Bob to *Read only*, then click *Stop sharing* | The editor of Bob becomes read only. At his next sync, `Trip/` goes away from his vault |
| F6 | admin | In one of the admin pages, click **End** for the peering | All the shares between the services stop. The folders from Alice go away from the vault of Bob |

`node scripts/dev/setup.ts --federation --plugin` copies a new build of the plugin into these
two vaults.

**In containers.** This is the same test with two containers from the Dockerfile, as in
production. Each service gives its peer and the devices the address
`http://host.docker.internal:<port>`. The containers resolve this name to this Mac, but the Mac
does not resolve it. Thus you must map the name to 127.0.0.1 when you start Obsidian:

```sh
scripts/dev/containers.sh                   # build, then alices-server on :18788 and bobs-server on :18789
node scripts/dev/setup.ts --containers      # vaults in dev/containers/vaults, and the peering
/Applications/Obsidian.app/Contents/MacOS/Obsidian --user-data-dir=/tmp/obsidian-containers \
  '--host-resolver-rules=MAP host.docker.internal 127.0.0.1'
scripts/dev/containers.sh down              # after the test: removes the two containers and their volumes
```

The different `--user-data-dir` separates this Obsidian from your own. Open the two vaults in it
and do steps F1 to F6.

## License

[AGPL-3.0](LICENSE). If you run a changed version of the service for other people, you must
offer them the source of that version.
