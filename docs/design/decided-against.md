# Decided against

These functions are decided against. Do not suggest them again without a new reason. The [non-goals](../design.md#non-goals) of the system and the alternatives for [web pages](web-pages.md#decided-against) have their own lists.

## Sync and Git

- A store for the content on the service, for example a change log, with Git only as an export. Git is the store, because the users own their content and it has an unlimited history.
- A function that skips a file that crashed Obsidian.
- A conflict solution that selects the newer or the larger file, because it loses text.
- Branches, staged files and amended commits.
- Progress while the service saves after **Save**, and while a login runs after its dialog closes. Nothing shows until the notice.
- The status bar of Remotely Save on a phone, because users tell that it is broken.

## Work together

- Live editing of canvases and bases.
- The list of the people who looked at a page, because it tells the owner what other people read.
- Messages by email or push while Obsidian is closed. The service has no mail server, and a plugin cannot get a push message.

## Functions that Obsidian or other plugins have

- Databases, forms and automations, because Obsidian has Bases and community plugins for them.
- Synced blocks, backlinks and templates, because Obsidian has embeds, links and templates.
- An AI assistant. An agent can have its own account with one shared folder. The author of its commits is then this account.

## Service

- An uptime probe of `/healthz` ([Monitoring](deployment.md)).

## Settings

These suggested settings are decided against:

- a reload after settings or plugins changed on a different device
- notices
- the names of other users at their cursors
- one folder for conflict copies
- the users who can save
- a template for commit messages
- an end date for a share
- live editing for each share
- the lifetime of sessions and invites
- a storage limit

## Functions that use the internal API of Obsidian

Each update of Obsidian can break them.

- The `raw` event of the vault for changes in `.obsidian/`.
- The status button on a phone.
- The function that keeps the phone on.
- Backups into File recovery.
