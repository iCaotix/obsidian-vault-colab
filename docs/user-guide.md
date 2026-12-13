# Vault Colab: a guide for users

For people who use the Vault Colab plugin in Obsidian: owners of a vault's repo, and
people with a folder shared with them. The plugin speaks English, or German when Obsidian
is set to Deutsch; this guide names its commands in English. How to run the service is in the
[README](../README.md); how it works inside, in the [design doc](design.md).

**Contents**

- [Adding a phone or tablet](#adding-a-phone-or-tablet)
- [Syncing and saving](#syncing-and-saving)
- [Sharing a folder](#sharing-a-folder)
- [Commits from other Git clients](#commits-from-other-git-clients)
- [Resolving a conflict](#resolving-a-conflict)
- [When something goes wrong](#when-something-goes-wrong)

## Adding a phone or tablet

Install Obsidian and the Vault Colab plugin on the new device first, and open a vault there,
an empty one will do. Then, on a device that is logged in, run **Add a device**, or click
it under Devices in the plugin's settings. It shows a QR code: scan it with the new
device's camera. Obsidian opens and logs the device in as you, without a password, and it
syncs the same vault as the device that showed the code. On that first sync it takes the
vault's settings and plugins in place of its own, and a notice names them; plugins only the
new device has go to the vault. Obsidian then offers to reload, to use them.

The code works once and for 15 minutes, and showing a new one stops the last. Whoever scans
it is logged in as you, so show it to no one else. On a device without a camera, copy the
link instead and paste it under **Log in**, *I have a setup link*. A device you no longer
have is logged out under **Logged-in devices**.

**Another vault on the same device.** An Obsidian vault that has synced keeps to its vault and
your account; otherwise the notes of both would end up in one. For another vault, or another
account, create a new, empty Obsidian vault, install the plugin there and log in. Copying the
folder of the first one does not work, since the copy syncs the same vault. Only when your vault
was deleted at the service can you choose another in the settings, and your files then go there.

## Syncing and saving

Your devices sync by themselves, against a working copy that the service keeps for each
repo. A change you make reaches everyone else with access within seconds, but it is not
in Git yet: it is **unsaved**, and the status bar counts it, for example `3 unsaved`.

**Save** (a command, and the ribbon button) commits every unsaved change of the vault to
the repo's branch, as one commit with whoever changed most as its author and everyone
else as co-authors. You can put it on Mod-S in Obsidian's hotkey settings. Whatever
nobody saved is saved by the service every night, at 3:00 in the service's time zone; a
repo's owners can change that in **Manage this vault's repo**, to after some hours without
changes, or to never.

In the plugin's settings, **Delay before sending changes** makes automatic sync wait longer
after your last change, for attachments added in bursts or a metered connection, and
**Largest file this device syncs** keeps big files off a phone: they stay on the other
devices.

A large file, such as a video, goes in pieces. The status bar says how far it is, and a phone
shows a notice. Close Obsidian or lose the connection halfway, and the next sync goes on where
it stopped; a phone syncs only while Obsidian is open in front. Notes you changed go out before
the large files of the same sync.

**Pause automatic sync**, for an hour or until you resume it, when a phone is on a bad
connection or you move many files around: a command, or a click on the status bar. Sync
now and Save still sync while it is paused.

**Show unsaved changes** (a command, or a click on the status bar) lists what the next Save
commits: every unsaved file, who changed it, and when; a renamed file shows as
`old → new`, and is saved or reverted whole. A field below takes a commit
message; turn on **Ask for a message on Save** in the settings to be asked on every Save. Click a file to see what changed
against Git. Tick files to save only those (**Save ticked**), or to throw their unsaved
changes away and go back to the version in Git (**Revert ticked…**). A revert does that for
everyone, also for changes other people made, and it can't be undone. In a folder shared
with you, you see and act on that folder only, and in a read-only share you can only look.
**Tick all** ticks every file at once.

**Revert all unsaved changes…** puts the whole vault back to the last save, after one
confirmation that names the files: every unsaved file, in every folder you may change. It
is for a mistake that reached everyone, such as a folder emptied by accident on a phone,
whose deletions synced to all devices. It only helps while those deletions are unsaved:
once someone saves, or the repo saves by itself, they are in Git, and the files come back
from Git's history instead (below).

## Sharing a folder

Right-click a folder of your own (on a phone, press and hold it) and choose **Share
folder…**. Start typing a name and pick the person, choose whether they can edit or only
read, and click **Share**. They add it to their vault with **Add a folder shared with
you**, or in the plugin's settings under *Shared with you*.

The file explorer marks shared folders with an icon at the end of the row: a share sign
for a folder you share, two people for one shared with you.

To change who has a folder, choose **Manage sharing…** in its menu: it lists everyone who
has it, with their access, and adds another person. **Stop sharing…** ends it for all of
them. The plugin's settings list every folder you share under *Shared by you*, and every
folder shared with you under *Shared with you*; **Manage shares** opens them.

When you stop sharing a folder, it leaves the other person's vault at their next sync, and
yours stays as it is. To give up a folder someone shares with you, choose **Leave folder
shared by …** in its menu: it goes from all your vaults, and only its owner can share it
with you again.

**Pictures in a shared note.** Only files inside the shared folder are shared. A picture a
shared note embeds from elsewhere in your vault, such as `Attachments/`, does not go along,
and the other person sees a broken embed. Put the picture into the shared folder, and both
of you have it, as one file.

There is one exception. Obsidian finds an embed such as `![[beach.jpg]]` by its name, each
in its own vault. If you both already have a `beach.jpg`, the note shows it to both of you,
though neither copy is shared. Know what that means:

- They are two files. If one of you edits the picture, the other still sees the old one.
- Obsidian compares the name only. With two different pictures of the same name, such as
  `IMG_0001.jpg`, each of you sees your own, and nothing warns you.
- If one of you renames the picture in Obsidian, the embed in the shared note is usually
  changed with it, and no longer finds the other's copy.
- An embed that names a folder, such as `![[Attachments/beach.jpg]]`, is less reliable when
  your folders differ.

## Commits from other Git clients

You may commit to the repo from anywhere else: the command line, a Git app, the host's
web page. The service picks the commit up and brings it to every device.

**When.** The service looks for new commits when a device syncs, but at most once a minute
per repo. Once it has found one, every connected device gets it within seconds. So it takes:

| Meanwhile… | A commit arrives after |
| --- | --- |
| someone has a live note of that repo open | about a minute |
| someone with access to the repo is working in it | about a minute, with their next sync |
| Obsidian is open somewhere, and nobody does anything | up to 5 minutes, when a device syncs by itself |
| no device is open | as soon as one is opened |

**To get it sooner,** run **Sync now**. If the service already looked within the last minute,
it does not look again yet: run it once more a minute later. A **Save** with unsaved changes
always looks first, since it commits on top of what is there.

**What happens to unsaved changes.** They stay. The service moves the working copy onto
the new commit, file by file:

| The commit… | Your unsaved change… | Result |
| --- | --- | --- |
| left the file alone | any | Your unsaved version stays. |
| changed the file the same way | edited it | Nothing to do: it is no longer unsaved. |
| changed other lines of a `.md` or `.txt` file | edited it | Both merge, and the result stays unsaved. |
| changed the same lines, or a file that is not text | edited it | The commit's version is at the path, and yours sits next to it as a conflict copy, such as `Packing (conflict 2026-12-09 anna).md`. |
| deleted the file | edited it | Your edit wins: the file stays. |
| edited the file | deleted it | The commit's edit wins: the file comes back. |

A conflict copy is an ordinary unsaved file. [Resolving a conflict](#resolving-a-conflict)
puts the two back together.

**Live notes** take the commit in live: whoever has the note open sees the text change.

**Your next Save** commits on top of the new commit. Vault Colab never force-pushes the
branch.

## Resolving a conflict

Run **Show conflicts**, or choose **Resolve conflict** in a conflict copy's menu in the file
explorer. The view shows the original and the copy side by side, or one above the other on a
phone, with the words that differ marked. With several conflicts, a list at the top picks one.

- **A note or another text file:** choose **Original**, **Copy** or **Both** for each change,
  or for all of them at once. Both puts the original's lines first. Canvases, Bases and JSON
  files have no Both, and **Done** waits while the choices don't make a readable file.
- **A picture, a PDF or any other file:** choose the version to keep.
- **The original is gone,** renamed or deleted: keep the copy under its name, or delete it.
- **A folder shared with you read only:** the original stays as it is. Take what you need out
  of your copy; Done deletes it.

**Done** writes the result to the original and deletes the copy, to wherever Obsidian puts
deleted files. Both changes sync like any other and are part of the next Save. If someone
changes one of the versions while you choose, the view follows and keeps the choices that
still apply.

## When something goes wrong

**History rewritten (force push).** Someone rewrote the branch: a rebase, an amend, or
`reset --hard` and a force push. The service takes the new history as it is, so every
file the rewrite dropped is deleted on every device. The repo's owners get a notice that
names the files and the old commit that still has them, for example `a1b2c3d4e5f6`. To
get them back, in a clone that has that commit (whoever force-pushed has it in
`git reflog`), run `git checkout a1b2c3d4e5f6 -- <file>…`, commit and push. The admin of
the service can also find it in the service's clone, until Git cleans it up.

**Branch deleted or renamed on the host.** Devices keep syncing with each other, and
nothing is lost, but every Save fails with `branch_missing` until the branch is back.
Either push the branch back, or, as an owner, set the new branch in **Manage this
vault's repo**, under Location. Unsaved changes move to the new branch.

**A shared folder moved or renamed outside Obsidian.** Obsidian refuses to move a shared
folder; Git does not. The share pauses: its recipients' devices stop syncing it and change
nothing. It resumes when the folder is back at its path, or the owner stops sharing it and
shares the new path.

**Paths a repo ignores.** A repo's owners can list paths, such as `.trash/` or `*.tmp`, in
**Manage this vault's repo**. Those stay on each device and never reach the others or Git.

**A file larger than the service's maximum** (25 MiB unless the admin changed it). It
stays in Git, and devices skip it with a notice that names the limit.

**The same file edited in Obsidian and in Git within a minute.** The service may not have
seen the commit yet when your edit arrives. Then the usual rules above apply, and you may
get a conflict copy.
