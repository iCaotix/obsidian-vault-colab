# TODO

The prioritized backlog. An item holds the decision, the sizing and a link to the
mechanism; the design is in [docs/design.md](docs/design.md). A finished item is deleted,
not checked off, and anything in it that still matters moves into the design doc or the
README.

**Contents**

- [Order of work](#order-of-work)
- [P3 — Deployment](#p3--deployment)
- [Features](#features)
- [Federation](#federation)
- [Parked](#parked)

**Priorities.** P0 holds what stops the end-to-end test in Obsidian. P1 holds behaviour
that is wrong today, P2 what the design doc describes but the code does not have yet, P3
milestone 7, Features new work that is decided, and Housekeeping the repo itself.
[Parked](#parked) holds the design's open questions and what may come later. There is no v1
milestone (dropped on 2026-12-09): live editing and federation are built and released, and
the backlog is one list in order of priority. P0, P1, P2 and Housekeeping are empty, and
their headings come back with their next item.

**Sizing.** `S` is hours, `M` is about a day, and `L` spans several sessions. A leading `!`
marks work whose mistake loses or overwrites notes, or leaks a credential, in a way that
is hard to see or hard to undo. `!` is about blast radius, not difficulty.

---

## Order of work

Plugin 0.7.0 and its service run on the home server, tried by the owner on iOS, Android and
desktop on 2026-12-12: syncing, a file over 15 MiB, three devices live in one note, GitHub
with a deploy key, setup links, and sharing on one service. What is left needs the owner:
accounts, devices, or the deployment repo.

1. [Deploy the service, then publish plugin 0.8.1](#p3--deployment), in that order.
2. [A GitHub token](#p3--deployment), which the service refused on 2026-12-12.
3. [Check how safe the service is on the public internet](#p3--deployment), before it gets
   a public name.
4. [Federation between machines](#federation).
5. [Git LFS per repo](#features), one switch per repo (decided 2026-12-11).

---

## P3 — Deployment

Milestone 7 of the design doc. The deploy itself is run by the owner from the deployment
repo, which holds the deployment and nothing else.

- [ ] `S` **Deploy the service, then publish plugin 0.8.1** (2026-12-12): shares in the
      settings, in a folder's menu and marked in the file explorer, and the share dialog's
      suggestions (design doc: Where shares are managed). The service goes first: it has the
      new `GET /users`, without which the dialog suggests only users of peers. The schema
      stays at version 15. The tag `plugin-0.8.1` makes a draft release on GitHub; publish
      it for BRAT once the service runs. 0.8.0 has a tag but no release: its job failed on
      a race in a test, and 0.8.1 is the same plugin.
      Tried in Obsidian 1.16.1 on macOS, and in its mobile emulation. Left: a phone.

- [ ] `S` **A GitHub token over HTTPS.** On 2026-12-12 the service answered `502` to all
      three verifies of a GitHub repo connected with a token, the last two after the token
      was replaced; the same repo then worked with a deploy key. The log and the audit log
      do not say why, only the notice did. Try again with a fine-grained token limited to
      the one repo, with **Contents: Read and write**, and keep the notice's text. HTTPS
      tokens are proven against a Gitea.

- [ ] `! M` **Check how safe the service is on the public internet** (asked on 2026-12-11).
      Today it runs on the LAN, and on the home server `/live` and `/events` go straight to
      the port with no proxy. Before it gets a public name behind Caddy, review it as an
      attacker on the internet would, against [Access rules and
      security](docs/design.md#access-rules-and-security) and the code, and write down
      what holds, what to fix, and what is accepted. **What to check:**
      **Surface:** every route that needs no session (`/login`, `/register`, `/setup`,
      `/admin`'s files, `/healthz`, the federation routes), and the WebSocket upgrades of
      `/live` and `/events`, which take the token as their first message; what Caddy should
      forward, and whether `/admin` should be reachable from outside at all or only from
      the LAN or a VPN. The service's own port must not be reachable around Caddy: with
      `VAULT_COLAB_TRUST_PROXY=1` anyone who reaches it directly picks their own
      `X-Forwarded-For` and escapes the login limit.
      **Accounts:** Argon2id's parameters, comparisons of tokens and codes in constant
      time, a login that tells known from unknown names by its timing, the per-username
      login limit used to lock someone out, invites and setup links (entropy, single use,
      lifetimes), sessions ended at peers.
      **Admin page:** its CSP, `frame-ancestors`, where its token lives, that every value is
      rendered as text; the API sends no permissive CORS.
      **Exhaustion** under the 256 MiB limit: open WebSockets and live documents per user
      and in all, slow clients (Node's `headersTimeout` and `requestTimeout`), body limits
      before the session check, big fetches, a disk filled through commits now that a
      storage quota is dropped, the rate limit buckets themselves in memory.
      **Git:** repo URLs that are options or other transports (`-o…`, `ext::`,
      `file://`; `auth_kind: none` only with `allowLocalRemotes`), `protocol.allow`,
      hooks and config of hostile repos, SSH options, the private address check and the
      known gap of a name that resolves differently after the verify, peer URLs through the
      same check, git's stderr in error answers (paths, URLs, a token in an HTTPS URL).
      **Federation:** signatures, replays, and what a malicious peer can read or do.
      **Logs:** no token or code in a URL that Caddy or the service logs.
      **Container and secrets:** non-root, read-only root file system, `cap_drop`,
      `no-new-privileges`, the master key as an environment variable (seen in `docker
      inspect`), image and npm dependencies (`npm audit`, Hono, Hocuspocus).
      **From outside:** once behind Caddy, scan the public name (TLS and HSTS, open ports,
      a ZAP baseline) and fuzz the path checks of the mount routes. **Result:** each fix an
      item of its own in P1, what is accepted written into the design doc's access rules,
      and the Caddy and role settings for a public deploy in the deployment repo.

## Features

- [ ] `! L` **Git LFS per repo, one switch** (ruled on 2026-12-11). **Use Git LFS** in
      **Manage this vault's repo**, for owners, and a list of file types filled in with
      pictures, PDF, audio, video and `zip`; everything else is the service's: the repo's
      `.gitattributes`, which holds the types, pointers in the trees, and uploading and
      downloading objects. Turning it on is always allowed; turning it off only while the
      working copy holds no LFS pointer. Devices see the content under its plain blob sha, so
      the plugin's sync protocol stays as it is. The service speaks the LFS batch API itself,
      not through `git-lfs`, so the token never reaches a storage host. The maximum file size
      stays as it is. `!` because a mistake leaves a pointer instead of a picture on every
      device, or a pointer on the host whose object never got there. The mechanism, the API
      and the tests are in [Git LFS per repo](docs/design.md#git-lfs-per-repo-proposal).
      **Check:** against Gitea and a test LFS server in `npm test`; then on GitHub with a
      deploy key and with a token: turn it on in a vault with pictures, save, clone the repo
      with `git lfs` on this Mac and see the pictures; a phone gets them too.

## Federation

Each person runs their own service, and the services, once peered, let their users share
folders with each other: a user logs in at her own service only, and content and access
stay with the service that owns the repo. Every user is listed to peers, and a service is
known by a name its admin sets, not a domain (ruled on 2026-12-08). The mechanism is in
[docs/design.md](docs/design.md#federation-between-services-proposal), and the steps to
build it, against the code, in [docs/federation-plan.md](docs/federation-plan.md). All ten
steps are built, released with plugin 0.3.1, and tested with two services in one process;
the README walks through it with two services on this Mac.

- [ ] `M` **Federation between machines.** Walked through in desktop Obsidian on this Mac
      on 2026-12-09, F1 to F6 of the README, against two services and against two
      containers: sharing to `bob@bobs-server`, adding it, live editing both ways, an image
      by itself, Save with Bob as author, read-only, stopping, and ending the peering in the
      admin page. Left: two machines such as a server and a laptop, over the LAN and over
      HTTPS, and Obsidian mobile with a folder from a peer.

## Parked

The design doc's [open questions](docs/design.md#open-questions), and work that may come
later. Dropped on 2026-12-09: an uptime probe of `/healthz`, live editing of canvases and
bases, login through an identity provider (OIDC), and these suggested settings: reloading
after settings or plugins changed elsewhere, notices, others' names at their cursors, one
folder for conflict copies, who may save, a commit message template, a share's end date,
live editing per share, session and invite lifetimes, and a storage quota.

- **Logging in without a password, beyond setup links** (suggested 2026-12-10). A logged-in
  device approving a new one by a short code, for a device without a camera (the
  plugin's **Add a device** shows a setup link as a QR code since 2026-12-11), and passkeys, which only work in a browser on the service's domain: in the
  admin page directly, and for the plugin through a browser and back by an `obsidian://`
  link carrying a one-time code, never the session token.
- **File history and restore in Obsidian, for owners** (suggested 2026-12-11). The user
  guide sends anyone who needs a file back from Git, after a force push or a deletion that
  was saved, to `git checkout`. Instead: **File history** of the open note (its commits
  with author and date, a diff against now, **Restore this version**), **Recently deleted
  files**, and **Undo a save**, which reverts a commit. A restore becomes an unsaved change
  like any other, so it goes through review and Save. Owners only, since history for
  recipients is a non-goal. The service needs a file's commits for a root mount, and a
  blob at a commit.
- **Resolving a conflict in a view of its own** (suggested 2026-12-11). **Show conflicts**
  only lists the copies, and merging by hand is hard on a phone. Instead: the original and
  its copy side by side, mine, theirs or both per change, and **Done** deletes the copy;
  the diff of **Show unsaved changes** could serve. Pictures and PDFs get a choice of one
  version.
- **Attachments and links across a share's edge** (suggested 2026-12-11). A vault that keeps
  its attachments in one folder, such as `Attachments/`, shares notes whose pictures the
  recipient never gets, and a picture the recipient pastes into a shared note lands in
  their own vault, a broken embed for the owner. Instead: **Share folder…** names the
  files outside the folder that its notes embed and offers to move them in; inside a share
  mount, new attachments go into the mount, whatever the vault's attachment setting; a sync
  names links in a share that point outside it. An embed by name alone works when both
  vaults have a file of that name (seen 2026-12-12, user guide: Pictures in a shared note),
  but it may be another picture, so compare the content, not only the name.
- **Inviting someone straight to a folder** (suggested 2026-12-11). A share needs an
  account, and only the admin makes invites, so a group can't grow without the admin.
  Instead: **Share folder…** takes someone without an account, and makes one link that
  creates the account, or a setup link, with the share waiting for them; whether owners may
  do this is a setting in the admin page. People at peers already come through federation.
- **What others changed while I was away** (suggested 2026-12-11). Live editing shows
  cursors, but the status bar's count is all a device shows otherwise. Instead: a **Recent
  changes** side pane (who changed which notes and when, saved or not, opening the note or
  its diff), and marks for unsaved files in the file explorer, as shared folders have since
  2026-12-12.
- **A first sync of a vault that has notes, with a dry run first** (suggested 2026-12-11).
  The first sync of a full vault against a full repo merges everything and makes conflict
  copies: the riskiest moment, and the first one. Instead: show what it will do (to upload,
  to pull, conflict copies) and ask; warn when Obsidian Git or Obsidian Sync also runs in
  the vault, so a move from either is a path, not a gamble.
- **Sharing with a group** (suggested 2026-12-11). A family or a small team takes one share
  per person and folder, and someone new is added to each by hand. Instead: a group is
  offered the folder, and people join or leave the group.
