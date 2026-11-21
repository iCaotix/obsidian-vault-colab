# Obsidian Vault Colab

Keeps Obsidian vaults in Git repos on any host and lets users share single
folders with each other. The design is in [docs/design.md](docs/design.md).

This is the proof of concept: milestones 1 to 5 of the design doc.

## Layout

| Package | What it is |
| --- | --- |
| [packages/shared](packages/shared) | Code both sides use: Git blob hashing, path rules, the sync classification table, the API types |
| [packages/service](packages/service) | The Vault Colab service: Hono on Node.js, SQLite through `node:sqlite`, `git` for every repo operation |
| [packages/plugin](packages/plugin) | The Obsidian plugin: an Obsidian-free sync engine in `src/sync/`, and the Obsidian shell in `src/main.ts` and `src/obsidian/` |

Node 24 or newer runs the service's TypeScript directly, so the service has no
build step. The plugin is bundled with esbuild.

## Commands

```sh
npm install
npm test                 # unit, API and end-to-end sync tests
npm run typecheck
npm run build:plugin     # packages/plugin/dist/main.js and manifest.json
```

The Git spike from milestone 1 runs against a throwaway Gitea container on
loopback ports and removes it afterwards (needs Docker):

```sh
packages/service/scripts/spike-gitea.sh
```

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

| Variable | Default | Meaning |
| --- | --- | --- |
| `VAULT_COLAB_MASTER_KEY` | none, required | Base64 of 32 random bytes |
| `VAULT_COLAB_ADMIN_PASSWORD` | none | Creates `admin` when the database has no users |
| `VAULT_COLAB_DATA_DIR` | `./data` | SQLite database and the bare clones |
| `VAULT_COLAB_PUBLIC_HOST` | `localhost` | Used in noreply addresses and the committer email |
| `VAULT_COLAB_FETCH_INTERVAL_MS` | `5000` | Minimum time between fetches of one repo |
| `PORT` | `8080` | HTTP port |

Invites are created through the API by the admin, `POST /invites`.

## Trying the plugin

Build it, then copy `packages/plugin/dist/main.js` and `manifest.json` into a
test vault at `.obsidian/plugins/vault-colab/` and enable the plugin. **Log in**
asks for the service URL; then choose or create the vault and connect its repo.
