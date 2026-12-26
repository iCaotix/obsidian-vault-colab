# Vault Collab: a guide for users

This guide is for people who use the Vault Collab plugin in Obsidian. They are owners of the
repo of a vault, or people with whom a folder is shared. The plugin shows its texts in
English, or in German when the language of Obsidian is Deutsch. This guide uses the English
names of the commands. The
[guide for the service](self-hosting.md) tells you how to run the service. The
[design doc](design.md) tells you how the service operates internally.

**Contents**

- [Installing the plugin](#installing-the-plugin)
- [Adding a phone or tablet](#adding-a-phone-or-tablet)
- [Syncing and saving](#syncing-and-saving)
- [Getting old versions back](#getting-old-versions-back)
- [Sharing a folder](#sharing-a-folder)
- [Sharing a note or a folder as a web page](#sharing-a-note-or-a-folder-as-a-web-page)
- [Commits from other Git clients](#commits-from-other-git-clients)
- [Resolving a conflict](#resolving-a-conflict)
- [When something goes wrong](#when-something-goes-wrong)

## Installing the plugin

Install the plugin with [BRAT](https://github.com/TfTHacker/obsidian42-brat), a plugin from the
community plugins of Obsidian:

1. In Obsidian, install BRAT and enable it.
2. In BRAT, add the beta plugin `iCaotix/obsidian-vault-collab`.
3. Open your setup link, or scan its QR code. The person who runs the service gives it to you.
   As an alternative, run **Log in** and enter the address of the service.

BRAT also installs the updates. The files of the plugin sync as all other files do. Thus the
other devices of a vault get an update at their next sync.

To stay on one version, enter its full tag in BRAT, for example `plugin-<version>`. To install the
plugin without BRAT, copy the files of a
[release](https://github.com/iCaotix/obsidian-vault-collab/releases) into
`<vault>/.obsidian/plugins/vault-collab/`.

## Adding a phone or tablet

1. Install Obsidian and the Vault Collab plugin on the new device.
2. On the new device, open a vault. An empty vault is sufficient.
3. On a device that is logged in, run **Add a device**. You can also click it under Devices
   in the settings of the plugin. The plugin shows a QR code.
4. Scan the QR code with the camera of the new device.

Obsidian opens and logs the device in as you. A password is not necessary. The new device
syncs the same vault as the device that showed the code.

On the first sync, the settings and plugins of the vault replace those of the new device. A
notice lists them. Plugins that only the new device has go to the vault. Obsidian then
offers to reload. Reload it to use the new settings and plugins.

You can use the code one time, for 15 minutes. A new code replaces the previous code. Do not
show the code to other persons, because a person who scans it is logged in as you.

If the new device has no camera, copy the link. On the new device, paste it under **Log
in**, *I have a setup link*. If you no longer have a device, end its session under
**Logged-in devices**.

**Another vault on the same device.** After its first sync, an Obsidian vault always uses
the same vault and the same account. This prevents a mixture of the notes of two vaults. To
use a different vault or a different account, do these steps:

1. Create a new, empty Obsidian vault.
2. Install the plugin there.
3. Log in.

Do not copy the folder of the first vault, because the copy syncs the same vault. You can
select a different vault in the settings only if your vault was deleted at the service. Your
files then go to the vault that you select.

## Syncing and saving

Your devices sync automatically with a working copy. The service keeps one working copy for
each repo. All other users with access get your change in some seconds, but the change is not
in Git at that time. It is **unsaved**. The status bar shows the number of unsaved files, for
example `3 unsaved`.

A phone or tablet has no status bar. There, the open note has an icon at the top while something
needs you: a bin while deletions wait, a pause sign while automatic sync is paused, or a disk
while there are unsaved files. Tap the icon to see the numbers and the menu of the status bar.

**Save** is a command and also a button in the ribbon. It commits all the unsaved changes of
the vault to the branch of the repo, as one commit. The author is the user who changed the
most. The other users who made changes are co-authors. You can set Mod-S as the hotkey for
Save in the settings of Obsidian.

The service also saves unsaved changes automatically each night, at 3:00 in the time zone of
the service. The owners of a repo can change this in **Manage this vault's repo**. The
service can then save after some hours without changes, or never.

The settings of the plugin contain these two values:

- **Delay before the plugin sends changes** is the time between your last change and the
  automatic sync. Use a longer delay if you add many attachments at the same time, or if
  your connection has a data limit.
- **Largest file this device syncs** prevents the download of large files, for example to a
  phone. These files stay on the other devices.

The plugin sends and receives a large file, for example a video, in pieces. The status bar
shows the progress. On a phone, a notice shows it. If you close Obsidian or lose the
connection during the transfer, the next sync continues where it stopped. A phone syncs only
while Obsidian is open in the foreground. In each sync, your changed notes go before the
large files.

**Pause automatic sync** stops automatic sync for one hour or until you resume it. Use it
when a phone has a bad connection, or when you move many files. It is a command, and it is
also in the menu of the status bar. You can still use Sync now and Save during the pause.

**Show unsaved changes** shows the changes that the next Save commits. It is a command, and
it is also in the menu of the status bar. The list contains all the unsaved files, the user
who changed each file, and the time. A renamed file shows as `old → new`. A save or a revert
always includes the two names.

- To see the changes of a file against Git, click the file.
- To write a commit message, use the field below the list. To get this question at each
  Save, set **Ask for a message on Save** to on in the settings.
- To save only some files, select them and click **Save selected**.
- To change files back to the version in Git, select them and click **Revert selected…**.
- To select all the files, click **Select all**.

CAUTION: A revert deletes the unsaved changes of the files for all users, also the changes
that other users made. You cannot undo it.

In a folder that is shared with you, you see and change only that folder. In a read-only
share, you can only look at the changes.

**Deleted files.** If you delete more files than the setting **Ask before more deletions
than** (20 by default) in one sync of a folder, the plugin does not send the deletions. It
lists the files and asks: **Delete all** sends the deletions to all devices, and **Restore
all** brings the files back. Until you answer, automatic sync stops, and the status bar shows
the number of deletions that wait. If you close the dialog, use **Review held deletions** to
open it again. A file that you only moved is not a deletion.

The plugin also asks if your deletions make a shared folder empty, because a shared folder
cannot be empty. Restore the files, or click **Stop sharing** (your folder) or **Leave the
share** (a folder shared with you).

When a different device deletes a file, your device moves it to the trash of your computer
or phone, or to the `.trash` folder of the vault. The trash does not sync.

**Revert all unsaved changes…** changes the full vault back to the last save. This includes
all the unsaved files in all the folders that you can change. One confirmation first shows
the names of the files. Use this command after an error that went to all the devices. For
example, a user deleted the contents of a folder on a phone, and the deletions synced.

This command is applicable only while the deletions are unsaved. After a save by a user or
an automatic save, the deletions are in Git. Then use **Recently deleted files** or **Undo a
save…** (see below).

## Getting old versions back

These commands are for the owners of a repo, and only for the files of your own repo. Each save
is one version. The commands never delete a version from Git.

- **File history** shows the versions of the open file. It is also in the menu of a file. Click
  a version to see its difference from the file now. **Restore** gives the file the content of
  that version.
- **Recently deleted files** lists the files that are in Git, but not in your vault. Click a
  file to see its content. Select the files and click **Restore selected**.
- **Undo a save…** lists the last saves. **Undo** takes the changes of one save back. If a user
  edited a file after that save, the edit stays. A notice lists the files that did not change.

The result goes to all devices and is unsaved. Thus you can examine it with **Show unsaved
changes**, and revert it there. Save commits it.

## Sharing a folder

1. Right-click one of your folders. On a phone, press and hold the folder.
2. Click **Share folder…**.
3. Type a name and select the person.
4. Select if the person can edit the folder or only read it.
5. Click **Share**.

The person adds the folder to their vault with **Add a folder shared with you**. This is also
possible in the settings of the plugin, under *Shared with you*.

The file explorer shows an icon at the end of the row of a shared folder. A share icon is for
a folder that you share. An icon with two people is for a folder that is shared with you.

To change the recipients of a folder, click **Manage sharing…** in its menu. The dialog lists
all the recipients and their access. You can also add a person there. To stop the share for
all the recipients, click **Stop sharing…**.

The settings of the plugin list all the folders that you share under *Shared by you*. They
list all the folders that are shared with you under *Shared with you*. The command **Manage
shares** opens these settings.

When you stop a share, the next sync of the recipient removes the folder from their vault.
Your folder does not change. To leave a folder that a person shares with you, click **Leave
folder shared by …** in its menu. The folder goes away from all your vaults. Only its owner
can share it with you again.

**Pictures in a shared note.** Only files in the shared folder are shared. A shared note can
embed a picture from a different folder of your vault, for example `Attachments/`. That
picture is not shared, and the other person sees a broken embed. Put the picture into the
shared folder. Then the two of you have the same file.

There is one exception. Obsidian finds an embed, for example `![[beach.jpg]]`, by its name in
each vault. If each of you already has a `beach.jpg`, the note shows a picture to each of
you, although the pictures are not shared. This has these effects:

- There are two files. If one person edits the picture, the other person still sees the old
  picture.
- Obsidian compares only the name. If two different pictures have the same name, for example
  `IMG_0001.jpg`, each person sees their own picture. There is no warning.
- If one person renames the picture in Obsidian, the embed in the shared note usually also
  changes. Then the embed does not find the picture of the other person.
- An embed with a folder name, for example `![[Attachments/beach.jpg]]`, is less reliable if
  the folders in the two vaults are different.

## Sharing a note or a folder as a web page

A web page is a copy of a note or a folder that each person with the link can read in a
browser. The person does not need an account or Obsidian. The page looks as the notes look in
your reading view, with your theme and your CSS snippets.

1. Right-click a note or a folder. On a phone, press and hold it. For the open note, you can
   also use the command **Share the current note as a web page**.
2. Click **Share as web page…**.
3. Select when the service deletes the page: after 1 day, 1 week or 1 month, or never.
4. Click **Create link**. If an embed puts a note from outside the folder into the page, the
   dialog lists that note. Click **Continue** to include it.
5. Click **Copy link**, and send the link to the persons who must read the page.

Things to know:

- **The page changes only when you update it.** Later edits of your notes are not on it. Click
  **Update** under *Web pages* in the settings of the plugin. The page then shows the notes as
  they are now. The link and the time of deletion stay the same.
- **Anyone with the link can read the page**, and can keep a copy of it. Send the link only to
  persons who can read the notes.
- **The operator of the service can read the page**, as all the notes that you sync. The operator can
  also see when a person opens it. Other persons need the link.
- **All your devices have the link.** The settings of the plugin list all your web pages under
  *Web pages*. Each device can use **Copy link** and **Delete**. After **Delete**, the link does not
  work. **Update** is on each device that syncs the vault of the page.
- **Only your own notes.** You cannot make a web page of a folder that a person shares with
  you.
- The page has no scripts. A folded callout is open, and a link to a note that is not in the
  page becomes text. Pictures that the device cannot read are not on the page.

## Commits from other Git clients

You can commit to the repo from a different client: the command line, a Git app, or the web
page of the host. The service finds the commit and sends it to all the devices.

**When.** The service looks for new commits when a device syncs, but a maximum of one time
each minute for each repo. After it finds a commit, all the connected devices get the commit
in some seconds. The table shows how long this takes:

| Condition | The commit comes after |
| --- | --- |
| A user has a live note of that repo open | approximately one minute |
| A user with access to the repo works in it | approximately one minute, with their next sync |
| Obsidian is open on a device, and no user works in it | a maximum of 5 minutes, when a device syncs automatically |
| No device is open | the time when a device opens |

**To get it sooner,** run **Sync now**. If the service looked for commits less than one minute
before, it does not look again. In that condition, run **Sync now** again one minute later. A
**Save** with unsaved changes always looks for commits first, because it puts its commit on
the last commit of the branch.

**What happens to unsaved changes.** They stay. The service applies the working copy to the new
commit, file by file:

| The commit… | Your unsaved change… | Result |
| --- | --- | --- |
| did not change the file | all changes | Your unsaved version stays. |
| made the same change to the file | edited it | The file is no longer unsaved. You do not have to do anything. |
| changed different lines of a `.md` or `.txt` file | edited it | The two changes merge, and the result stays unsaved. |
| changed the same lines, or a file that is not text | edited it | The version of the commit is at the path. Your version is a conflict copy in the same folder, for example `Packing (conflict 2026-12-09 14-32-05 anna).md`. |
| deleted the file | edited it | Your edit has priority, and the file stays. |
| edited the file | deleted it | The edit of the commit has priority, and the file comes back. |

A conflict copy is a usual unsaved file. To join the two versions again, see [Resolving a
conflict](#resolving-a-conflict).

**Live notes** receive the commit live. All users who have the note open see the text change. If the
commit and the last live text changed the same lines, the version of the commit is in the note, and
the live version is a conflict copy. A notice tells this.

**Your next Save** puts its commit on the new commit. Vault Collab never pushes the branch with
force.

## Resolving a conflict

A conflict occurs when two versions of a file changed the same lines, for example on a phone
without a connection and on a computer. One version stays in the file, and the other version
becomes a conflict copy adjacent to it. This also applies to a note that is open: it is not live
until the sync made the copy.

Run **Show conflicts**, or click **Resolve conflict** in the menu of a conflict copy in the
file explorer. The view shows the original and the copy side by side. On a phone, it shows one
above the other. The words that are different have a mark. If there is more than one
conflict, select one from the list at the top.

- **A note or a different text file:** click **Original**, **Copy** or **Both** for each
  change, or for all the changes together. Both puts the lines of the original first.
  Canvases, Bases and JSON files do not have Both. You can click **Done** only when your
  choices make a valid file.
- **A picture, a PDF or a different type of file:** select the version to keep.
- **The original does not exist,** because it was renamed or deleted: keep the copy with its
  name, or delete the copy.
- **A folder that is shared with you as read only:** the original does not change. First, copy
  the text that you want to keep from your copy. Done deletes the copy.

**Done** writes the result to the original and deletes the copy. The copy goes to the location
that Obsidian uses for deleted files. The two changes sync as usual and are part of the next
Save. If a user changes one of the versions while you make your choices, the view also
changes. It keeps the choices that still apply.

## When something goes wrong

**History rewritten (force push).** A person rewrote the branch with a rebase, an amend, or
`reset --hard` and a force push. The service accepts the new history. Thus all the devices
delete the files that are not in the new history. The owners of the repo get a notice. It
gives the names of the files and the old commit that contains them, for example
`a1b2c3d4e5f6`.

To get the files back, an owner uses **Recently deleted files**. This is possible for the last
force push. For an earlier one, or if the service made a new clone after it, do these steps:

1. Find a clone that contains the old commit. The person who did the force push has it in
   `git reflog`. The admin of the service can also find it in the clone of the service, until
   Git removes it.
2. In that clone, run `git checkout a1b2c3d4e5f6 -- <file>…`.
3. Commit the files and push the commit.

**Branch deleted or renamed on the host.** The devices continue to sync with each other, and no
data is lost. But each Save gives the error `branch_missing` until the branch is there again.
Push the branch to the host again. As an alternative, an owner can set the new branch in
**Manage this vault's repo**, under Location. The unsaved changes then move to the new branch.

**A shared folder moved or renamed outside Obsidian.** In Obsidian, the plugin does not let you
move a shared folder. Git does not prevent this. The share then pauses. The devices of the
recipients do not sync the folder and do not change it. To continue the share, put the folder
back at its path. As an alternative, the owner can stop the share and share the new path.

**Paths a repo ignores.** The owners of a repo can list paths, for example `.trash/` or
`*.tmp`, in **Manage this vault's repo**. These files stay on each device. They do not go to
the other devices or to Git.

**A `.gitignore` in the repo** also applies, as in Git. Its files stay on your device. This is
useful for settings that contain API keys, for example `.obsidian/plugins/*/data.json`. A change
applies with the next sync. A file that is already in the repo continues to sync. To remove it,
first make a copy of the file outside the vault. Then delete the file in the vault and save. If
you put it back, it stays only on your device. The history of Git still contains the old versions.
If one contains an API key, make a new key.

**Pictures, PDFs, audio and video in Git LFS.** An owner can set **Use Git LFS** to on in
**Manage this vault's repo**, and change the file types. The host must accept Git LFS, for
example GitHub, GitLab, Gitea or Forgejo. Files of these types then go to LFS, and the repo
gets a small pointer for each. The files move with the next save. Older versions of the files
stay in the history of the repo. Devices see no difference. To clone such a repo on a
computer, install `git lfs` first. A repo that already uses Git LFS, for example from Obsidian
Git, works without a change. The maximum file size of the service also applies to LFS files.

**A file larger than the service's maximum.** The admin sets the maximum. The file stays in
Git. The devices skip it and show a notice with the limit.

**Two files with names that are different only in letter case.** For example, `README.md` and
`Readme.md`. macOS and Windows cannot store the two files. The devices do not sync them and
show a notice. All the other files sync. Rename or delete one of them with your Git client.

**A push that the Git host does not accept.** For example, the branch is protected, or a file
is larger than the limit of the host. **Save** then shows the reason of the host, and the
changes stay unsaved.

**The same file edited in Obsidian and in Git within a minute.** It is possible that the
service did not see the commit before your edit came. Then the rules above apply, and you can
get a conflict copy.
