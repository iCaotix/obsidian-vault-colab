# Obsidian Vault Collab

Vault Collab keeps Obsidian vaults in Git repos on all types of Git host. Users can share single
folders with each other, and type in the same note at the same time.

![The same note in the vaults of Alice and Bob. Each person sees the cursor of the other](docs/images/live-editing.webp)

- **Your notes stay in your Git repo**, for example on Gitea, GitLab, GitHub or an SSH server.
- **Devices sync automatically**, on desktop and mobile. Git on the device is not necessary.
- **You decide when to commit.** **Save** makes one commit of all the changes.
- **You can share one folder** with a person who has no access to your repo.
- **You can share a note or a folder as a web page** with persons who have no account. The page
  looks as your reading view, and a person needs the link to open it.

The system has two parts: a service, which you run on your server, and a plugin for Obsidian.
The person who runs the service can read all the connected vaults.

## Screenshots

| Share one folder | Review the changes before you save |
| --- | --- |
| ![The dialog that shares a folder, with the access of each person](docs/images/share-folder.webp) | ![The unsaved changes of each file, with the names of the persons who made them](docs/images/unsaved-changes.webp) |
| **Resolve a conflict** | **Manage the accounts** |
| ![The two versions of a note side by side, with a choice for each change](docs/images/resolve-conflict.webp) | ![The admin page with the list of accounts](docs/images/admin-page.webp) |

## Deploying with Docker Compose

```sh
git clone https://github.com/iCaotix/obsidian-vault-collab.git
cd obsidian-vault-collab
cp .env.example .env            # then enter the master key, the admin password and the host name
sudo install -d -o 1000 -g 1000 -m 700 data
docker compose up -d --build
```

The service then answers at `http://localhost:8080`, only on the server. Devices connect through a
reverse proxy with HTTPS. [Running your own service](docs/self-hosting.md) contains all the steps:
the settings, the reverse proxy, the first account, updates and backups.

## Installing the plugin

Add the beta plugin `iCaotix/obsidian-vault-collab` in
[BRAT](https://github.com/TfTHacker/obsidian42-brat). The
[guide for users](docs/user-guide.md#installing-the-plugin) contains the steps.

## Documentation

| Document | Contents |
| --- | --- |
| [User guide](docs/user-guide.md) | How to use the plugin: sync, save, share, conflicts |
| [Running your own service](docs/self-hosting.md) | Deployment, updates, backups and settings |
| [Design](docs/design.md) | How the service and the plugin operate |
| [Development](docs/design/development.md) | The packages, the commands, the dependencies and the tests |
| [End-to-end test in Obsidian](docs/obsidian-test.md) | The manual test with two vaults, also with two services |
| [Scenario tests in Obsidian](docs/scenario-tests.md) | The automatic tests with three devices in Obsidian, their results and findings |
| [Releasing the plugin](docs/releasing.md) | The steps of a release |
| [TODO](TODO.md) | The open work |

## License

[AGPL-3.0](LICENSE). If you run a changed version of the service for other people, you must
offer them the source of that version.
