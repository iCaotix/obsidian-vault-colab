# Development and testing

## Packages

| Package | Contents |
| --- | --- |
| [packages/shared](../../packages/shared) | The code that the plugin and the service both use: the Git blob hash, the path rules, the sync classification table and the API types |
| [packages/service](../../packages/service) | The Vault Collab service. It uses Hono on Node.js, SQLite through `node:sqlite`, and `git` for all repo operations |
| [packages/plugin](../../packages/plugin) | The Obsidian plugin. The sync engine in `src/sync/` does not use Obsidian. The Obsidian part is in `src/main.ts` and `src/obsidian/`. The texts in English and German are in `src/i18n/`. For a new text, add a key to `en.ts` and to `de.ts` |

Node runs the TypeScript of the service directly. Thus the service has no build step. The oldest Node version is in `engines` in [package.json](../../package.json). esbuild bundles the plugin.

## Commands

```sh
npm install
npm test                 # unit, API and end-to-end sync tests
npm run typecheck
npm run check            # Biome: format and lint
npm run fix              # Biome: apply the format and the safe fixes
npm run build:plugin     # packages/plugin/dist/: main.js, manifest.json and styles.css
```

The [CI](../../.github/workflows/ci.yml) runs the checks, the tests and the build of the plugin. Before you push, run `npm run typecheck`, `npm test` and `npm run check`. The settings of Biome are in [biome.json](../../biome.json). Biome does not change Markdown files.

This script tests SSH and Git against a temporary Gitea container on loopback ports. It removes the container after the test. Docker must be installed.

```sh
packages/service/scripts/spike-gitea.sh
```

## Dependencies

There are only a small number of dependencies. The service uses Hono and zod. The plugin uses `node-diff3`. For the other functions, the code uses the built-in modules of Node (`node:sqlite`, `crypto.argon2`, WebCrypto). Some parts are custom code although a library exists, because the library is not better for this use:

- **Git** runs as the `git` command, and not through a library such as isomorphic-git. The reasons are SSH, the speed of packs, and the Git functions of the host.
- **Deploy keys** come from `ssh-keygen`. Node can make Ed25519 keys, but it cannot write them in the private key format of OpenSSH.
- **Rate limits** are token buckets with `Retry-After` for each user and category. `hono-rate-limiter` counts in fixed windows.
- **The lock for each repo and the subtree cache** are some lines of code each. `async-mutex` has no lock for each key. `lru-cache` adds a dependency for a small map.
- **Path checks** are the most important part of the access rules. They stay in our own code, where all the rules are visible and have tests.

## Ideas from other products

Use the ideas of other products, but never their code:

- **Obsidian Sync:** the code of Obsidian is not open. The terms of Obsidian permit its examination only for the development of non-commercial plugins. Use the public API.
- **Remotely Save:** the sync code, in `pro/`, has the PolyForm Strict license.
- **Obsidian Git:** it has the MIT license.
- **Notion:** it keeps pages in its own database on its own servers. Here, notes are files in Git. Thus only the functions for people who work together are applicable.

## Running the service from source

```sh
cd packages/service
VAULT_COLLAB_MASTER_KEY="$(openssl rand -base64 32)" \
VAULT_COLLAB_ADMIN_PASSWORD='choose-one' \
VAULT_COLLAB_PUBLIC_HOST=localhost \
VAULT_COLLAB_DATA_DIR=./data \
PORT=8080 \
  npm start
```

The settings are in [Settings](../self-hosting.md#settings). For a test with Obsidian, `npm run dev:server` is easier ([End-to-end test in Obsidian](../obsidian-test.md)).

## Tests

These are the types of tests. All of them run on one machine and without a Git host:

- **Unit and API tests** (`npm test`) run the service in the same process, against bare repos in a temporary folder. The sync engine of the plugin runs against the same service, with the files of the vault in memory or on the disk. Thus the tests include all the parts from end to end, but not the Obsidian shell.
- **Two encoders:** the plugin encodes file content as base64 and hashes as hex with `toBase64()` and `toHex()` of `Uint8Array`. Not all runtimes have these methods. Without them, the plugin uses its own fallback code, which is slower.
    - `npm test` runs the tests of the plugin and the shared package two times: without the methods and with them.
    - The methods of Node can be missing or incomplete. Thus the run with the methods replaces them with functions on `Buffer` (`test/with-native-encoding.ts`).
- **Random operations** (`packages/plugin/test/random-sync.test.ts`): two devices of one user, a recipient and a different Git client do random work: new notes, edits, renames, deletions, live typing, syncs that stop, lost connections, saves and pushes. The sync, the live editor and the service are the real ones. After each round, all the devices must have the same files. Each line that no user deleted must be in a note or in a conflict copy, and never two times in one file.
    - `npm test` runs some short rounds with fixed seeds. The same seed gives the same operations, but not the same timing.
    - After a change to the sync, to live editing or to the working copy, do a longer run with different seeds: `RANDOM_SEED=7 RANDOM_ROUNDS=50 npx vitest run --project default packages/plugin/test/random-sync.test.ts`. An error shows the operations of its round.
- **The container** (`npm run docker:smoke`) builds the image and runs one commit through `git` in it.
- **Obsidian** (`npm run dev:server`, `npm run dev:setup`, and the [test procedure](../obsidian-test.md)) runs the service from source with its data in `dev/`. It prepares two vaults, Alice and Bob, with the plugin installed.
- **Scenarios in Obsidian** (`npm run scenarios:setup`, `npm run scenarios`, [Scenario tests](../scenario-tests.md)) run 30 scenarios and some extra tests with three vaults in a second Obsidian. A script controls the vaults over CDP. The results are in `scripts/scenarios/results`.

**The file adapter of Obsidian.** The file layer uses these properties of the adapter:

- `adapter.list('/')` gives vault paths and includes folders with a dot.
- `stat().mtime` stays the same for a file without changes. Thus a second **Sync now** without edits pushes and pulls nothing.
- `rename` does not replace a file.
- A note that is open in an editor shows a pulled change immediately.
- Obsidian reports the renames of the files in a folder before the rename of the folder. The rename records of the plugin include this condition.

`npm run spike:large -- <vault folder>` installs a separate test plugin, which measures large files on a device.

**Local repos.** For a test, Git hosts without a setup are necessary. Thus the service can use a local bare repo as a remote: `POST /repos` with `auth_kind` `none` and a path on the host of the service as `url`, without a credential. The service accepts this only with `VAULT_COLLAB_ALLOW_LOCAL_REMOTES=1`, which `npm run dev:server` and the tests set. The plugin offers it in **Connect this vault's repo** as *Local path, no credential (only for tests)*.

WARNING: Never set `VAULT_COLLAB_ALLOW_LOCAL_REMOTES` in production. With it, all users can read all paths on the host as a repo.

**Code layout of the service.** The folders and files have these functions:

- `app.ts` only connects the parts. It contains the middleware for all requests, in sequence: the access log, the cache headers, the body limits, the session, and `adminOnly` on `/admin/*`. It also contains the route modules. The public modules are before the session, and the others are after it.
- `routes/` contains one module for each area: accounts, admin accounts, admin service, admin vaults, peers, vaults, repos, shares, mounts, live, snapshots, and pages (the web pages without a session). Each module gets one `Deps` object (`http/context.ts`) and changes a request into a call and an answer. `http/schemas.ts` contains the request bodies.
- `domain/` contains the rules:
    - `mounts.ts`: the access rules and the contents of a mount
    - `changes.ts`: the changes of a device
    - `history.ts`: the history of files, restore and undo
    - `gitignore.ts`: the `.gitignore` files that apply in a mount
    - `vaults.ts`: vaults and their repo
    - `accounts.ts`: accounts, their invites, logins and setup links
    - `shares.ts`: shares, also those of a peer, and how they are offered, changed, added and ended
    - other modules: ownership, repo credentials and live documents

  Each action in `accounts.ts` and `shares.ts` is one function and writes one entry to the audit log. A rejected action writes none (`test/audit.test.ts`).
- `store/` contains all the queries, with one module for each table (`users.ts`, `sessions.ts`, `vaults.ts`, `mounts.ts`, `shares.ts`, `repos.ts` and others). The live tables are in `live.ts`, the audit log is in `audit.ts`, and all the row types are in `rows.ts`. Outside this folder, only the schema in `db.ts` contains SQL. Thus each query is there only one time. A store function runs one statement, or some statements that belong together. An example is the deletion of a user and all the rows that refer to them.
- `repos.ts` contains `RepoManager`, which owns the clones and their lock. `work-backups.ts` makes the backups of the working copies on the host, and gets access to a clone only through the lock of the manager. `autosave.ts` does the automatic saves, and `main.ts` runs it each minute. `uploads.ts` writes the raw uploads of a device to the disk and into a clone, and records for one hour who uploaded each file. `snapshots.ts` keeps the encrypted web pages and deletes them at their time ([Web pages](web-pages.md)).
- `admin/` is the admin page, in TypeScript with Preact:
    - `index.html` is an empty page, `admin.css` contains the styles, and `main.tsx` draws `app.tsx` into the body.
    - `app.tsx` does the login and the logout, and contains the sidebar. It loads the answers of the service for the pages, again after each action.
    - `pages/` contains one component for each page: status, activity, accounts, invites, sessions, vaults, repos, shares, web pages, peers, password.
    - `ui.tsx` contains the setting rows, groups, forms, dropdowns, toggles and panels, and the button that asks before its action.
    - `setup.tsx` contains the setup link with its QR code and the welcome sheet. `api.ts` contains the requests.
    - The page imports `@vault-collab/shared` for `parseSetupLink` and for the types of the answers. The routes that send the answers also use these types. The type of each request body comes from the schema of the service in `http/schemas.ts`.
    - The icons come from `lucide-preact`, each from its own module through `icons.ts`. The index of the package exports all its icons. With the index, esbuild parses them at each start and uses most of the memory of the container.
- `admin-page.ts` bundles the page with esbuild into one script when the service starts. Thus there is no build step. If the page does not compile, the service stops. The service gives out the page, the style and the script, and never the source files. After the bundle is made, the code stops esbuild. If not, `buildSync` keeps a worker thread and the esbuild process, which use much memory while the service runs.
- `viewer-page.ts` bundles the script of the viewer of web pages (`viewer/main.ts`) in the same way, and puts it into the page. The CSP permits only this script, by its hash. `viewer/` has its own `tsconfig.json`.
- `git/` contains the Git work, and `federation/` contains the requests between services. The live server is in `live.ts`, and the event server is in `events.ts`.

**Tests of the service.** `npm run typecheck` examines the folder `admin/` with its own `tsconfig.json`. `test/admin-page.test.ts` runs the bundle in jsdom against a service. It includes the login, all the pages, an account and its setup link, an ended session, a repo and a vault, and an invite. A different test calls all the routes below `/admin` and on `/invites`, and makes sure that they reject a user who is not an admin.

The tests start their services from one fixture, `test/service.ts`. Each `describe` block (`useService`) or test (`startService`) has its own service, with its users registered and logged in. The service runs in the same process. With `serve`, it runs on a port with live editing and events, as in `main.ts`. The federation tests start two of these services and make a peering between them. Each block makes the vaults and shares that it uses. Thus it can run alone and does not depend on a different block.

**Code layout of the plugin.**

- `main.ts` only registers and connects the parts. It loads the settings (`settings.ts`) and makes the parts in `obsidian/` in the sequence of their dependencies. It registers the commands, the vault and workspace events, the editor extension, the setup link handler and the settings tab.
- `obsidian/core.ts` contains the data that all the parts share: the settings, the home client, the services of the mounts, `/me` with its vault, and the session. The parts that use the session get a message when it ends.
- The parts are:
    - `account.ts`, `repo.ts`, `sharing.ts` and `web-pages.ts`: the commands of each area
    - `render.ts`: renders notes for a web page
    - `syncing.ts`: the sync of the vault and its messages
    - `saving.ts`: Save, the list of unsaved files and Revert all
    - `history.ts`: the file history, the deleted files and the undo of a save
    - `status-bar.ts`: the status bar, its icon on a phone, and the pause of automatic sync
    - `header-icon.ts`: an icon in the header of a view on a phone
    - `live.ts`, `events.ts`, `folder-marks.ts` and `settings-tab.ts`

  Each part gets the core and only the other parts that it calls. `obsidian/modals/` contains one file for each dialog.
- Texts and decisions that do not use Obsidian are functions with tests:
    - `sync-report.ts`: the sync report, and the texts for a pause and for lost push access
    - `status.ts`: the line in the status bar, and the icon on a phone
    - `alerts.ts`: the alerts for the size and the history
    - `review.ts`: the confirmation of a revert
    - `shares.ts`: the share status of a folder, the effect of a rename, and the recipients that the share dialog suggests
    - `folder-marks.ts`: the marks in the file explorer
    - `web-page.ts`: the HTML document of a web page, the removal of unsafe parts, and the list of web pages. It uses the DOM, and its tests run in jsdom. `web-page-css.ts` is the base CSS of a web page
    - `repos.ts`: the managed repo, its automatic saves, and the file types for Git LFS
    - `live/user.ts`: the colors of the live cursors
- `sync/` and `live/` contain the engines, which do not use Obsidian. `test/layers.test.ts` makes sure of this, also for the files that they import. Thus `api-error.ts` and `base64.ts` are separate from the client in `api.ts`.

**Tests of the plugin.** The engines and the client run against the service in the same process. The parts in `obsidian/` run with a replacement for Obsidian (`test/obsidian-stub.ts`) and get their core from `test/parts.ts`. Their dialogs are mocks that give the answer of the user. Thus a test can make sure that the plugin asks before it deletes, reverts or disconnects. The dialogs themselves have no automatic tests. The [end-to-end test](../obsidian-test.md) includes them.

**Dialogs on every screen.** The dialogs and the settings tab are rows of `Setting` in Obsidian. `styles.css` contains the additional rules for them, with the class `vault-collab` as their scope (`SCOPE` in `modals/form.ts`).

- Rows are directly in the dialog, and never in their own box. Obsidian removes the padding from the first row and the last row of a box. Rows that show and hide change one by one.
- A row with a text area, a URL or three controls is `stacked`. Its controls go below its text at all widths.
- Headings use `setHeading()`.
- The keyboard of a phone is above the page, and Obsidian gives its height in `--keyboard-height`. The dialogs end above the keyboard, and `keepFieldVisible` in `modals/form.ts` scrolls to the field with the focus.
- On a phone, controls share a line if they fit, and wrap if they do not. The test for this is German at a width of 320 px, because the German texts are longer.

## Upgrades

The plugin and the service are released together. Update the service first, then the plugin on the devices. The versions of a device, a service and its peers can be different, if their [protocol versions](api.md#versions) can operate together. If not, the sync stops and tells which side to update.

A change of the protocol can increase one or the two numbers of `PROTOCOL` in `packages/shared/src/version.ts`:

- **`version`:** the other side must know that this side has a new function or a new field.
- **`oldest`:** also set it to the new version if a side with an older version loses data, shows incorrect data or gets errors. All the devices, services and peers with an older version then stop until their update. Thus do this only if there is no other solution.

A new field that an older side ignores without a bad effect changes neither of the two.

When the service starts, it changes a database of an older schema version to its own version (`SCHEMA_VERSION` and `MIGRATIONS` in `db.ts`), in one transaction. If there is no migration for the version, or the version is newer, it stops and does not change the database.

A change of the schema increases `SCHEMA_VERSION` and adds a migration from the version before it. The same rule applies to the state of the plugin (`data.json` and its state folder): if a change makes the state of the version before it incorrect, the change also converts that state.
