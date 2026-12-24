# .gitignore

The `.gitignore` files of a repo apply to the sync, and thus also to the commits. A device does not send a file that they ignore. The file stays on that device, and does not go to the other devices, to the service or to Git. An example is the `data.json` of a plugin, which can contain API keys.

They apply as in Git, also with exceptions (`!`), sets of characters (`[a-z]`), and a `.gitignore` in a subfolder. Letter case has no effect, as in Git on macOS and Windows.

**The difference to the ignore lists.** The [ignore list](sync.md#rules-for-edge-cases) of a device or of a repo has priority, and applies to all the files that it matches. A `.gitignore` applies only to files that the working copy does not have.

## The rules

- **A file that the working copy has** continues to sync, as a tracked file in Git. To remove it from the repo, delete it on one device. It then goes away on all the devices, but stays in the history of Git. A new file with the same name is ignored.
- **A deletion on a different device** also deletes the file here. If this device changed the file, the file stays, but it does not go out again.
- **A note that moves into an ignored folder** stays only on that device. The other devices delete it.
- **The `.gitignore` files always sync,** also if they ignore themselves. Without this, the other devices do not know the rules. The exception is a `.gitignore` in a folder that a different one ignores.
- **A change of a `.gitignore`** applies immediately. The device sends the changed file first and alone, and then starts again. Thus the service knows the new rules before the device sends other files. This also applies to the first sync with an empty repo. A `.gitignore` in a subfolder waits for those above it.
- **A deleted rule** makes the files usual new files, and they go out.
- **Two changed versions** of a `.gitignore` merge line by line, as notes do.
- **A new note in an ignored folder** cannot become live (`409 ignored`), because a live document makes the file in the repo.
- **A restore** from the [history](history.md) can bring an ignored file back into the working copy. It is then a file that the working copy has, as after `git add -f`.

## The limits

The `.gitignore` files that apply in a mount have a maximum of 1,000 files and 256 KiB together. The folders of one check have a maximum of 5,000. The time and the memory of `git check-ignore` increase with these numbers, and the temporary folder is in the memory of the container.

Above a limit, the answer is `409 gitignore_too_large`, and the sync of that mount stops with this message while the device has new files. The service does not examine only a part of the rules, because a file that must stay on the device then goes into the repo. To continue, make the `.gitignore` files smaller, or delete some of them, in a different Git client.

One user can have 2 checks at the same time, and all the users together 4. Above that, the answer is `429`, and the plugin waits.

## How a device knows the ignored files

The service examines the rules with `git check-ignore`. Thus there is no second implementation of the patterns.

1. `GET /mounts/{id}/tree` answers `gitignore`: a hash of the files that apply in the mount, or null if there are none.
2. If it is not null, the device sends the paths of its new files to `POST /mounts/{id}/ignored`. The answer contains those that are ignored.
3. The device keeps the answers in memory until the hash changes. It does not read an ignored file, because this file can be large.

**In a shared folder,** the `.gitignore` files of the folders above it also apply. The recipient gets only the answers for their own paths, and never the patterns of the owner.

The clones are bare, and the command needs the files in a folder. Thus the service writes only the `.gitignore` files into a temporary folder, and deletes it after the answer.

A device with an older plugin does not ask, and sends these files.

**Code.** `git/gitignore.ts` runs the command, and `domain/gitignore.ts` selects the files that apply in a mount. In the plugin, `askIgnored` and `newRules` in `sync/engine.ts` contain the steps of the device.
