# Running your own service

This guide is for the person who runs the service. It tells you how to deploy it with Docker
Compose, and how to update it and back it up. [Deployment](design/deployment.md) in the design
tells you why the container operates in this way.

**Contents**

- [Deploying with Docker Compose](#deploying-with-docker-compose)
- [A service only for the local network](#a-service-only-for-the-local-network)
- [Updates](#updates)
- [Backups](#backups)
- [Settings](#settings)

## Deploying with Docker Compose

These items are necessary:

- A server with Git, Docker and Docker Compose 2.24 or newer.
- A DNS name that points to the server, for example `notes.example.com`.
- Ports 80 and 443 of the server, open to the internet. The reverse proxy uses them to get its
  certificate and to serve HTTPS.

### 1. Get the files

```sh
git clone https://github.com/iCaotix/obsidian-vault-collab.git
cd obsidian-vault-collab
cp .env.example .env
chmod 600 .env
```

### 2. Enter the settings

Make the master key:

```sh
openssl rand -base64 32
```

Then enter these values in `.env`:

- `VAULT_COLLAB_MASTER_KEY`: the output of the command.
- `VAULT_COLLAB_ADMIN_PASSWORD`: a long password, between the single quotes.
- `VAULT_COLLAB_PUBLIC_HOST`: the DNS name of the service.

CAUTION: Store the master key also in a different safe place, for example a password manager.
It encrypts all the repo credentials. With a different key, the service cannot read them.

You can add all the variables in [Settings](#settings) to `.env`.

### 3. Start the service

Make the folder `data` for the database and the clones. The service runs as the user with the
UID 1000, and the folder must belong to this user. Then start the service:

```sh
sudo install -d -o 1000 -g 1000 -m 700 data
docker compose up -d --build
docker compose ps
```

After some seconds, the status is `healthy`. If it is not, `docker compose logs` shows the
cause. The first start makes the user `admin`.

The service now answers only on the server, at `http://localhost:8080`.

### 4. Make it available through HTTPS

Put a reverse proxy in front of the service. This is the configuration for
[Caddy](https://caddyserver.com), which gets the certificate automatically. Use your DNS name:

```caddyfile
notes.example.com {
	@admin path /admin /admin/*
	respond @admin 404

	reverse_proxy 127.0.0.1:8080
}
```

If Caddy already runs on the server, add this block to its `Caddyfile` and reload it.

If there is no reverse proxy, run Caddy with the service. Write the block to `caddy/Caddyfile` in
the folder of the repo. Then make the file `compose.override.yaml` adjacent to `compose.yaml`.
Docker Compose reads it automatically:

```yaml
services:
  caddy:
    image: caddy:2
    network_mode: host
    volumes:
      - ./caddy:/etc/caddy:ro
      - ./caddy/data:/data
    restart: unless-stopped
```

Caddy keeps its certificates in `caddy/data`.

Run `docker compose up -d` again. Caddy uses the network of the server directly. Thus the service
sees the correct address of each client, which is necessary for the login limits.

A different reverse proxy must do these three things:

- Forward WebSockets. Live editing and events use them.
- Add the address of the client as the last entry of `X-Forwarded-For`.
- Reject `/admin` and all the paths below it.

To make sure that the service is available, open `https://notes.example.com/healthz`. It shows
`{"ok":true}`.

### 5. Open the admin page

The admin page is at `/admin`. It is not available from the internet, because the proxy rejects
it. Open it through SSH. Run this command on your computer and keep it open:

```sh
ssh -L 8080:127.0.0.1:8080 your-server
```

Then open `http://localhost:8080/admin` and log in as `admin`. The page has these functions:

- Accounts. The admin can make an account and give its user a setup link with a QR code, and a
  welcome sheet to print.
- The vaults and the repos of the accounts. The admin can also set them up there.
- Invites, sessions, the status of the service, an overview of shares, and the activity log.

Make an account for each person, also for yourself. Each person then
[installs the plugin](user-guide.md#installing-the-plugin) and logs in with the setup link.

Before you give access to other people, read [On the public
internet](design/security.md#on-the-public-internet). It contains the protections and the risks
that stay.

## A service only for the local network

Without a reverse proxy, devices can connect directly through HTTP.

WARNING: HTTP has no encryption. Passwords, session tokens and notes go through the network as
plain text. Use this only in a network that you trust.

1. In `.env`, remove `VAULT_COLLAB_TRUST_PROXY`. Set the address of the server:

   ```sh
   VAULT_COLLAB_PUBLIC_HOST=192.168.1.10
   VAULT_COLLAB_PUBLIC_URL=http://192.168.1.10:8080
   ```

2. Make the file `compose.override.yaml` adjacent to `compose.yaml`:

   ```yaml
   services:
     vault-collab:
       ports: !override
         - 8080:8080
   ```

3. Run `docker compose up -d --build`. The admin page is at `http://192.168.1.10:8080/admin`.

If your Git host is also in the local network, set `VAULT_COLLAB_PRIVATE_GIT_HOSTS`. If not, the
service rejects its address.

Web pages also operate on HTTP. All persons on the network between a reader and the service can
then read a web page ([Web pages](design/web-pages.md#what-the-operator-can-see)).

## Updates

An update can change the database. To go back to the version before, you must then have a copy of
the old database. Thus make a [backup](#backups) first. Then run these commands in the folder of the repo:

```sh
git pull
docker compose up -d --build
```

Also update the plugin on the devices. The plugin and the service are released together.
[Upgrades](design/development.md#upgrades) tells you which versions you can skip.

### From a version with the name Vault Colab

The service gives the database and the working copies their new names when it starts. The names
in the deployment are different. Thus do these steps, after a [backup](#backups):

1. Stop the service with `docker compose down`, before `git pull`.
2. In `.env` and `compose.override.yaml`, replace `VAULT_COLAB_` with `VAULT_COLLAB_` and the
   service `vault-colab` with `vault-collab`. Also change the reverse proxy if it uses the name
   of the container.
3. Run the commands for an update.
4. Update each peer at the same time. Until then, the shared folders between the two services
   do not sync.
5. Tell the users to [change the plugin](user-guide.md#changing-from-the-plugin-vault-colab).

## Backups

Back up these two items, in different places:

- **The database snapshot**, `/data/backup/vault-collab.sqlite`. Do not back up the live database,
  because a copy of it can be damaged.
- **The master key.** Without the key, you cannot use a restored database.

The service writes the snapshot when it starts and then each hour. These commands write one
immediately and copy it to the server:

```sh
docker compose exec vault-collab node src/backup.ts
docker compose cp vault-collab:/data/backup/vault-collab.sqlite ./vault-collab.sqlite
```

A backup of `/data/snapshots` is not necessary. It contains the encrypted web pages. After a
restore, the service deletes the pages without a file, and the users can make them again.

A backup of `/data/clones` is not necessary. This folder contains the working copy of each repo,
with the changes that are synced but not saved. The service pushes the working copy to the host
of the repo as `refs/vault-collab/work`, less than 5 minutes after a change.

**Restore.** Put the same master key in `.env`. The commands replace the database of the service
with the copy:

```sh
docker compose down
docker compose run --rm -T --entrypoint sh vault-collab \
  -c 'rm -f /data/vault-collab.sqlite* && cat > /data/vault-collab.sqlite' < vault-collab.sqlite
docker compose up -d
```

CAUTION: The folder `data` contains the database and the clones. Git ignores this folder, thus
`git clean -dx` deletes it.

## Settings

After a change in `.env`, run `docker compose up -d`.

| Variable | Default | Function |
| --- | --- | --- |
| `VAULT_COLLAB_MASTER_KEY` | none, necessary | Base64 of 32 random bytes |
| `VAULT_COLLAB_ADMIN_PASSWORD` | none | Makes `admin` when the database has no users |
| `VAULT_COLLAB_DATA_DIR` | `./data` | The folder for the SQLite database and the bare clones. With Docker Compose, it is always `/data`, which is the folder `data` adjacent to `compose.yaml` |
| `VAULT_COLLAB_PUBLIC_HOST` | `localhost` | The host in noreply addresses and in the email address of the committer |
| `VAULT_COLLAB_SERVER_NAME` | the public host | The name that peers use for this service, as in `jenny@jennys-server`. It contains lower-case letters, digits, dots and dashes. A domain is not necessary. You cannot change the name while the service has peers, because the service does not start with a new name (federation) |
| `VAULT_COLLAB_PUBLIC_URL` | `https://` and the public host. `http://localhost:<PORT>` for `localhost` | The address at which peers connect to this service: scheme, host and port, without a path (federation) |
| `VAULT_COLLAB_FETCH_INTERVAL_MS` | `60000` | The minimum time between fetches of one repo for reads. A save always fetches |
| `VAULT_COLLAB_WORK_BACKUP_MS` | `300000` | The maximum time after a change before the service pushes the working copy to the host of the repo as its backup. `0` stops this |
| `VAULT_COLLAB_AUTOSAVE_HOUR` | `3` | The hour of the automatic save at night, in the time zone of the service. It applies to repos with the setting for each night (the default). `off` stops it |
| `VAULT_COLLAB_BACKUP_INTERVAL_MS` | `3600000` | The time between database snapshots for backups. `0` stops them |
| `VAULT_COLLAB_MAX_FILE_MB` | `25` | The largest file that the service accepts, in MiB (1 to 2048). The plugin skips larger files and shows a notice. Large files stream to the disk and through git. Thus the memory of the service does not increase with this value. But each device has a full file in memory while it sends or verifies the file. Thus test a larger value with the phones and tablets that sync |
| `VAULT_COLLAB_MAX_PAGE_MB` | `50` | The largest web page, in MiB (1 to 2048). A device has the full page in memory while it makes the page |
| `VAULT_COLLAB_PAGE_QUOTA_MB` | `500` | All the web pages of one user together, in MiB. `0` stops web pages |
| `VAULT_COLLAB_TRUST_PROXY` | not set | Set this to `1` behind a reverse proxy, for example Caddy. The login limit for each client address then uses the last `X-Forwarded-For` entry |
| `VAULT_COLLAB_PRIVATE_GIT_HOSTS` | not set | Git hosts on private addresses that repos can use, for example a Gitea on the LAN. Enter host names, addresses or subnets with commas between them (`git.lan,192.168.1.0/24`). The service rejects all other private addresses as the host of a repo |
| `TZ` | UTC in the container | The time zone of the service, for example `Europe/Berlin` |
| `PORT` | `8080` | The HTTP port. With Docker Compose, it is always `8080`. Change `ports` as an alternative |
