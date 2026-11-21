# TODO

The prioritized backlog. An item holds the decision, the sizing and a link to the
mechanism; the design is in [docs/design.md](docs/design.md). A finished item is deleted,
not checked off, and anything in it that still matters moves into the design doc or the
README.

**Contents**

- [Order of work](#order-of-work)
- [P0 — Running in Obsidian](#p0--running-in-obsidian)
- [P1 — Correctness](#p1--correctness)
- [P2 — Missing from the design](#p2--missing-from-the-design)
- [P3 — Deployment](#p3--deployment)
- [Housekeeping](#housekeeping)
- [Parked](#parked)

**Priorities.** P0 holds what stops the end-to-end test in Obsidian. P1 holds behaviour
that is wrong today, P2 what the design doc describes but the code does not have yet, and
P3 milestone 7. [Housekeeping](#housekeeping) is the repo itself. [Parked](#parked) holds
the design's open questions and the work after v1.

**Sizing.** `S` is hours, `M` is about a day, and `L` spans several sessions. A leading `!`
marks work whose mistake loses or overwrites notes, or leaks a credential, in a way that
is hard to see or hard to undo. `!` is about blast radius, not difficulty.

---

## Order of work

These come first, in this order.

1. [Run the end-to-end walkthrough in Obsidian](#p0--running-in-obsidian)
2. [Pause a share whose folder is gone instead of emptying it](#p1--correctness)
3. [Refuse mount names that are dot-folders](#p1--correctness)

---

## P0 — Running in Obsidian

- [ ] `M` **Run the end-to-end walkthrough in Obsidian and fix what breaks.** The sync
      engine and the file layer are tested on disk against the real service, but the
      Obsidian shell (`src/main.ts`, `src/obsidian/modals.ts`) has never run inside
      Obsidian. The walkthrough is the table in the README, steps 1 to 13, against
      `npm run dev:server` and `npm run dev:setup`; do `npm run dev:setup:manual` once too.
      Most likely to break: the order of `rename` events when a folder moves (the mount
      rename and the shared-folder block in `onRename`), and the dialogs.
      **Check:** every step in the README table gives its expected result in Obsidian 1.15.

- [ ] `S` **Confirm the DataAdapter assumptions on desktop.** The file layer relies on
      `adapter.list('/')` listing the root with vault paths and dot-folders included,
      on `stat().mtime` staying the same for a file nobody touched (the scan reuses the
      base hash when size and mtime match), and on `writeBinary` to a note that is open in
      an editor reloading that editor. The disk test fakes these semantics; Obsidian may
      differ. **Check:** a second Sync now with no edits pushes and pulls nothing, and an
      open note shows a pulled change.

- [ ] `!S` **Decide whether `.DS_Store` syncs.** The owner ruled that every file syncs.
      `src/sync/contexts.ts` skips Finder's `.DS_Store` anyway, because between two Macs it
      only produces binary conflict copies. Either the owner confirms the exception and the
      design doc's "Excluded from sync" row names it, or the exclusion goes.

## P1 — Correctness

- [ ] `!S` **Pause a share whose folder is gone instead of emptying it.** The design doc
      sets such a share to `broken` and pauses its recipients' syncs. The service never
      sets `broken`: when the owner deletes or renames the shared folder outside Obsidian,
      `GET /mounts/{id}/tree` returns an empty list, and every recipient's next sync deletes
      all unchanged files in the mount as remote deletions. The notes survive only in the
      owner's history. Fix in the tree read: a share prefix with no files at a head where
      it had files before becomes `broken`, and a broken mount answers `410`-like without
      touching local files. Recipients deleting every file themselves is the hard case.
      **Check:** a test removes the shared folder in the owner's repo with plain git; the
      recipient's sync deletes nothing and reports the share as broken.

- [ ] `!S` **Refuse mount names that are dot-folders.** `POST /shares/{id}/mounts` and
      `PATCH /mounts/{id}` accept any single segment, so a recipient can name a mount
      `.obsidian` or `.trash`. The root mount then stops syncing that folder, and the
      shared notes land in the config folder. Refuse names starting with `.`, in the
      service and in the dialog. **Check:** an API test gets `400` for `.obsidian`.

- [ ] `S` **Keep pending renames for a mount whose sync failed.** `syncNow` clears
      `pendingRenames` after every run, even when a mount threw. The rename then goes out
      as a delete plus a create, which loses the file's identity in history but no data.
      Keep the pairs of failed mounts.

- [ ] `S` **Detect rewritten history on every fetch, not only on verify.** The design doc's
      "History rewritten (force push)" row logs it when the stored head is no longer an
      ancestor of the fetched one. `RepoManager.verify` does that; `RepoManager.fresh`
      does not compare at all.

- [ ] `S` **Serve blobs without listing the whole tree each time.** `GET /mounts/{id}/blob`
      calls `mountTree`, which runs `git ls-tree -r` over the mount for every single file.
      A first sync of a large vault pulls one blob per file. Use the subtree cache the
      endpoint already fills, keyed by head. **Check:** pulling 1000 files runs one
      `ls-tree` per head, not 1000.

- [ ] `S` **Say clearly when a repo lost push access.** A `no_push` repo makes the commit
      request fail with `409 no_push`; pulls still ran, but the notice shows a generic
      "did not sync". The design doc wants syncs that only pull, with a notice naming the
      repo, until an owner fixes the credential.

- [ ] `M` **Test what the end-to-end tests do not cover yet.** A merge in a read-only share,
      more than 50 changes split into several commits, a case collision coming back from
      the service, a clean revoked mount being deleted, and two devices of one user
      editing the same note.

## P2 — Missing from the design

- [ ] `!S` **Rate-limit the API.** The design doc sets 60 commit requests and 600 reads per
      user and minute. Nothing limits anything today, including `/login` and `/register`,
      which are open to password guessing.

- [ ] `M` **Repo management in the plugin.** The API can rotate the deploy key, change the
      URL or branch, change the size alert step, add or remove a co-owner, and disconnect
      a repo. The plugin offers none of it; the settings only connect and verify.

- [ ] `S` **Ask before accepting a moved repo with a different history.** The design doc's
      "Repo moves to another host" row has the owner confirm when the stored head is not
      in the new history. `verify` only notes it in `state_detail`.

- [ ] `M` **An admin page.** The design doc has a page at `/admin` for invites, accounts and
      sessions. The admin endpoints exist as JSON only; invites can also be created from the
      plugin.

- [ ] `S` **Session list per user.** `sessions.device_name` is stored "to show in a session
      list", but no endpoint lists a user's sessions or ends one other than the current.

## P3 — Deployment

Milestone 7 of the design doc. The deploy itself is run by the owner from the selfhosted
repo.

- [ ] `M` **A container image for the service.** Node 24 with `git` and `openssh-client`,
      pinned to an exact version tag. Where it is built and stored is an
      [open question](docs/design.md#open-questions), decided after the proof of concept.

- [ ] `S` **Confirm the Node built-ins are stable enough.** The service uses
      `node:sqlite` and `crypto.argon2`. Check their stability in the Node release the
      image pins, and pin that release.

- [ ] `!M` **The `vault_colab` role in the selfhosted repo.** Compose stack under
      `/srv/vault_colab`, Caddy site, the DNS record, `mem_limit`, the
      uptime probe of `/healthz`, and the vaulted `vault_colab_master_key` and
      `vault_colab_admin_password`. `VAULT_COLAB_ALLOW_LOCAL_REMOTES` must not be set in
      production: it lets any user read any path on the host as a repo.

- [ ] `!S` **Back up the database consistently.** The service runs SQLite in WAL mode. A
      plain file copy taken by restic while it writes can be unusable. Take a
      `VACUUM INTO` or `.backup` copy before the backup, and back up that copy. Losing the
      master key makes every stored credential unreadable, so it has to be recoverable from
      the vault, not only from the host.

- [ ] `S` **The service's hostname.** An [open question](docs/design.md#open-questions);
      the Caddy site and the DNS record need it.

- [ ] `S` **How devices get the plugin.** Copying `main.js` by hand works for the test. For
      real use: BRAT from a release in this repo, or the community catalogue later. The
      release build should drop the inline source map (`esbuild.config.mjs`).

- [ ] `M` **Test against other hosts.** SSH deploy keys are proven against Gitea only, and
      HTTPS tokens against nothing. Milestone 1 asked for one other host: GitHub or GitLab,
      with a deploy key and with a fine-grained token.

- [ ] `M` **Test on Obsidian mobile.** `requestUrl`, the DataAdapter on iOS and Android,
      and base64 encoding of large files without `Buffer`.

## Housekeeping

- [ ] `S` **Keep one copy of the design doc.** It exists twice: the claude.ai doc and
      `docs/design.md`, which was exported from it once and has already drifted (the dev
      setup, `auth_kind: none` for local repos, the `.DS_Store` exclusion, the **Manage
      shares** command). Decide which is the source and retire the other.

- [ ] `S` **Bring the design doc up to the code.** The commit request's `base_head` is
      sent but the service ignores it, because it checks each file's `sha` instead. The
      repo access type `none` for local test repos is not described. Either use `base_head`
      or drop it from the protocol.

- [ ] `S` **CI on the Gitea repo.** Run `npm run typecheck` and `npm test` on every push.

- [ ] `S` **A formatter and linter.** Nothing enforces a style yet.

- [ ] `S` **Choose a license.** Needed before the plugin goes anywhere public.

## Parked

The design doc's [open questions](docs/design.md#open-questions) and the work it puts
after v1.

- **Git LFS.** Whether the service fetches and pushes LFS objects through its clones, and
  which hosts it must support. Files over 25 MB are skipped until then.
- **The size alert's default step.** 1 GB, warning every owner each time a repo passes
  another step. Is that the right default?
- **Who can invite.** Only the admin today.
- **Login through an identity provider (OIDC).** Planned for after v1.
- **Automatic sync.** v1 syncs only on **Sync now**; a sync after a quiet period could
  become a setting.
- **Live co-editing.** A non-goal of v1; Yjs on top of this sync is the candidate.
