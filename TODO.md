# TODO

The prioritized backlog. An item holds the decision, the sizing and a link to the
mechanism; the design is in [docs/design.md](docs/design.md). A finished item is deleted,
not checked off, and anything in it that still matters moves into the design doc or the
README.

**Contents**

- [Order of work](#order-of-work)
- [P3 — Deployment](#p3--deployment)
- [Parked](#parked)

**Priorities.** P0 holds what stops the end-to-end test in Obsidian. P1 holds behaviour
that is wrong today, P2 what the design doc describes but the code does not have yet, and
P3 milestone 7. Housekeeping is the repo itself. [Parked](#parked) holds the design's open
questions and the work after v1. P0, P1, P2 and Housekeeping are empty, and their headings
come back with their next item.

**Sizing.** `S` is hours, `M` is about a day, and `L` spans several sessions. A leading `!`
marks work whose mistake loses or overwrites notes, or leaks a credential, in a way that
is hard to see or hard to undo. `!` is about blast radius, not difficulty.

---

## Order of work

What is left needs the owner: accounts, devices, or the selfhosted repo.

1. [Test against GitHub](#p3--deployment): a throwaway repo, a deploy key and a
   fine-grained token.
2. [The `vault_colab` role](#p3--deployment) in the selfhosted repo, once it is
   decided where the image is built and stored.
3. [Test on Obsidian mobile](#p3--deployment), iOS and Android.

---

## P3 — Deployment

Milestone 7 of the design doc. The deploy itself is run by the owner from the selfhosted
repo.

- [ ] `!M` **The `vault_colab` role in the selfhosted repo.** Compose stack under
      `/srv/vault_colab`, a Caddy site and a DNS record for
      its public name (ruled on 2026-11-21), `mem_limit`, the
      uptime probe of `/healthz`, and the vaulted `vault_colab_master_key` and
      `vault_colab_admin_password`. `VAULT_COLAB_ALLOW_LOCAL_REMOTES` must not be set in
      production: it lets any user read any path on the host as a repo; `VAULT_COLAB_TRUST_PROXY=1`
      must be, so the login limit sees each client's address instead of Caddy's. restic backs up
      the snapshot `backup/vault-colab.sqlite`, never the live database file, and the
      master key has to be recoverable from the vault, not only from the host: losing it
      makes every stored credential unreadable.

- [ ] `M` **Test against GitHub.** SSH deploy keys are proven against Gitea only, and HTTPS
      tokens against nothing. The second host is GitHub (ruled on 2026-11-21): a deploy key
      with write access, and a fine-grained token limited to the one repo.

- [ ] `M` **Test on Obsidian mobile, iOS and Android.** `requestUrl`, the DataAdapter on
      both, and base64 encoding of large files without `Buffer`.

## Parked

The design doc's [open questions](docs/design.md#open-questions) and the work it puts
after v1.

- **Git LFS, after v1** (ruled on 2026-11-21). Open: whether the service fetches and pushes
  LFS objects through its clones, and which hosts it must support. Files over 25 MB are
  skipped until then.
- **Login through an identity provider (OIDC).** Planned for after v1.
- **Automatic sync, after v1, as a setting** (ruled on 2026-11-21): for example a sync after
  a minute without typing, and one at startup. v1 syncs only on **Sync now**.
- **Live co-editing.** A non-goal of v1; Yjs on top of this sync is the candidate.
