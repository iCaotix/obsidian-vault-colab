# End-to-end test in Obsidian

All the parts of this test run on this computer: the service, two local bare repos as the Git
hosts, and two test vaults with the plugin. The vaults belong to Alice and Bob. All the files
are in `dev/`, which Git ignores.

After a change that users can see, do the applicable steps here. The change is complete only
after this test. The file functions of Obsidian are different from those of Node, and the
automatic tests use a replacement for them.

```sh
npm run dev:server      # terminal 1: the service on http://localhost:8787, admin / admin-password
npm run dev:setup       # terminal 2: builds the plugin, makes the repos, vaults and accounts
```

In Obsidian, use **Open folder as vault** for `dev/vaults/Alice` and for `dev/vaults/Bob`. Each
vault opens in its own window. When Obsidian asks, trust the author. The plugin then loads. The
commands are in the command palette under *Vault Collab*.

You can keep the test vaults out of your own Obsidian, which can stay open. To do this, start a
second Obsidian with its own profile:

```sh
/Applications/Obsidian.app/Contents/MacOS/Obsidian --user-data-dir=/tmp/obsidian-dev
```

In the second Obsidian, paste setup links under **Log in**. If you open an `obsidian://…` link,
it goes to your own Obsidian.

| Step | In | Do | Result |
| --- | --- | --- | --- |
| 1 | Alice | **Log in** as `alice` / `alice-password`, and use the vault *Alice* | The status bar shows: not synced yet |
| 2 | Alice | Wait some seconds. Then use **Save** (or the ribbon icon) | The status bar shows: synced, and `N unsaved` until the save. `dev/remotes/alice.git` contains the notes and `.obsidian/`. It never contains `plugins/vault-collab/data.json` or `workspace.json` |
| 3 | Alice | Right-click `Projects/Trip`. Use **Share folder…** with `bob` (the dialog suggests the name while you type), can edit | A notice tells that the folder is shared. `Trip` has a share icon in the file explorer |
| 4 | Bob | **Log in** as `bob` / `bob-password`, and use the vault *Bob* | |
| 5 | Bob | Use **Add a folder shared with you**, and keep the name *Trip* | `Trip/` shows with Packing.md and Route.md, and an icon with two people. `Private/` does not show |
| 6 | Bob | Edit `Trip/Packing.md` in a second editor tab and close the tab. Thus the note is not live. Add an image to `Trip/` | |
| 7 | Alice | Wait some seconds | The edit and the image of Bob are in `Projects/Trip/`, and no user ran a command. There is nothing new in `dev/remotes/alice.git` until a user saves |
| 7a | Bob | Use **Save** | There is one commit by Bob in the repo of Alice |
| 8 | the two vaults | Set **Automatic sync** to off. Edit different lines of one note. Use **Sync now** in Alice, then in Bob | The sync of Bob merges the two edits |
| 9 | the two vaults | Edit the same line. Use **Sync now** in Alice, then in Bob. Set **Automatic sync** to on again | There is a `(conflict … bob)` copy in the folder of the note. After the next sync, it is in the two vaults |
| 9a | Bob | Use **Show conflicts**, select a version for each change, and click **Done** | The note contains the selected text and opens in the position of the view. The copy goes away, after the next sync in the two vaults |
| 10 | Bob | Rename the folder `Trip` | The mount gets the new name. Nothing changes in the repo of Alice |
| 11 | Alice | Rename `Projects/Trip` | The plugin rejects this and shows a notice: stop the share first |
| 12 | Alice | **Manage shares** opens the settings. Under *Shared by you*, set Bob to *Read only*. Then Bob edits and syncs | The notice of Bob shows that changes in read-only folders are not uploaded |
| 13 | Alice | Right-click `Projects/Trip` and use **Stop sharing…**. Then Bob syncs | The shared folder of Bob goes away. If it had edits that were not synced, it stays as `… (unshared)` |

## History

Do these steps after step 9a, in the vault of Alice.

| Step | Do | Result |
| --- | --- | --- |
| H1 | Save a note, rename it, change it, and save again. Open it and use **File history** | The list shows the versions, also with the first name. A click shows the lines that are different |
| H2 | Click **Restore** at the first version | The open note shows the old text immediately. The status bar shows `1 unsaved` |
| H3 | Delete two notes and save. Use **Recently deleted files**, click **Select all**, then **Restore selected** | The two notes are back in the two vaults |
| H4 | Use **Undo a save…** for the save with the rename | The note has its first name again. Edits after that save stay |

## Web pages

Do these steps after step 3, while Alice is logged in. First copy the folder
`scripts/dev/render-test` into the vault of Alice as `Render test`. Its notes contain callouts,
math, a Mermaid diagram, code, a picture, embeds, footnotes and properties.

| Step | In | Do | Result |
| --- | --- | --- | --- |
| W1 | Alice | Right-click `Render test`, use **Share as web page…**, keep 1 week, click **Create link** | The dialog lists `Welcome.md`, which an embed brings into the page. After **Continue**, it shows the link and the date of deletion |
| W2 | a browser | Open the link | The page looks as the reading view of Alice, with the three notes in a tree: `Sub folder` is closed, and a click opens and closes it. A click on a note in the list, and on a link to *Second note*, shows that note. The folded callout is open |
| W3 | Alice | Open `Render test/Second note.md`, use the command **Share the current note as a web page** with *Never*, and **Copy link** | The clipboard contains the link. Under *Web pages* in the settings, the two pages have **Copy link**, **Update** and **Delete** |
| W4 | Alice | Rename `Render test/Second note.md`, change its text, and click **Update** for its page. Then load its link again in the browser | The dialog shows the same link as before. The browser shows the new text. A second device of Alice, for example with **Add a device**, shows the same link and **Update** after its sync |
| W5 | Bob | Use **Share as web page…** on a note in `Trip/`. Then, in the settings of Alice, **Delete** the first page | Bob gets a notice that only notes of his own repo can become a web page. After the deletion, the link of the first page shows that the page is not available |

## Live editing

Do these steps between steps 11 and 12, while the share is active and
editable. A note is live while it is open in an editor. The status bar shows this.

| Step | In | Do | Result |
| --- | --- | --- | --- |
| L1 | the two vaults | Open `Projects/Trip/Packing.md` (Alice) and `Trip/Packing.md` (Bob) | The status bars show `● Live with bob` and `● Live with alice` |
| L2 | the two vaults | Type in the note. Alice types more than Bob | Each person sees the text of the other, and the other cursor with its name. The name never goes into the text. Nothing is in the repo of Alice until **Save**. Then there is one commit by Alice, with `Co-authored-by: Bob` |
| L3 | Alice | Use Cmd+Z, and **Edit → Undo** | Only the edits of Alice go away. The edits of Bob stay |
| L4 | Alice | In **Manage shares**, set Bob to *Read only*, then to *Can edit* | The status of Bob shows `read only`, and his editor accepts no input. Then he can edit again |
| L5 | Bob | Open `Trip/Route.md` in the same tab | The tab follows the file. Route is live, and Packing does not change |
| L6 | — | Stop the service (Ctrl+C in terminal 1). Bob types a line. Start the service again | In less than one minute, the two vaults are live again. The line of Bob is in the two windows. After **Save**, it is in the repo one time |
| L6a | — | Stop the service. Alice and Bob each change the same line to a different text. Start the service again | One version is in the note in the two vaults, and the other version is in a conflict copy. A notice tells this. The note is live again in less than one minute |
| L7 | the two vaults | Use **Sync now** while the note is live, then **Save** | There is no conflict copy, and there is one commit of the note |

## Other commands

To see the author of each commit in the repo of Alice, run this command:

```sh
git -C dev/remotes/alice.git log --format='%h %an (committed by %cn): %s'
```

`npm run dev:setup:manual` makes only the repos and the vault folders, and shows two invite
codes. Use it to test the steps that the quick setup does automatically:

1. Use **Log in** with *I have an invite* to create the account.
2. Use **Connect this vault's repo** with *Local path, no credential* and the repo path from
   the output.

The admin can make more invites with **Create an invite (admin)**.

After you change the plugin, run `npm run dev:plugin`. It builds the plugin and copies it into
the two vaults. Then reload Obsidian (Cmd+R) in each vault. To delete `dev/`, stop the server
and run `npm run dev:reset`.

## Federation: two services

Alice logs in at `alices-server` and Bob logs in at `bobs-server`. The two services are peers.
All the files are in `dev/federation/`.

```sh
npm run dev:federation        # terminal 1: alices-server on :8788 and bobs-server on :8789
npm run dev:setup:federation  # terminal 2: builds the plugin, makes accounts, repos, vaults and the peering
```

Open `dev/federation/vaults/Alice` and `dev/federation/vaults/Bob` in Obsidian. Each person logs
in at their own service.

| Step | In | Do | Result |
| --- | --- | --- | --- |
| F1 | Alice | **Log in** and wait for the first sync. Then use **Share folder…** for `Projects/Trip` with `bob@bobs-server` (the dialog suggests the name while you type) | A notice tells that the folder is shared |
| F2 | Bob | Use **Add a folder shared with you** | The dialog shows *Trip from alice@alices-server*. When Bob adds it, `Trip/` comes with its notes. Bob never logs in at alices-server |
| F3 | the two vaults | Open `Trip/Packing.md` (Bob) and `Projects/Trip/Packing.md` (Alice), and type | The note is live in the two directions. Alice sees `bob@bobs-server` at his cursor |
| F4 | Bob | Add an image to `Trip/` and wait | The image goes to Alice automatically. Her **Save** commits it with Bob as the author |
| F5 | Alice | In **Manage shares**, set Bob to *Read only*, then click *Stop sharing* | The editor of Bob becomes read only. At his next sync, `Trip/` goes away from his vault |
| F6 | admin | In one of the admin pages, click **End** for the peering | All the shares between the services stop. The folders from Alice go away from the vault of Bob |

`node scripts/dev/setup.ts --federation --plugin` copies a new build of the plugin into these
two vaults.

### In containers

This is the same test with two containers from the Dockerfile, as in
production. Each service gives its peer and the devices the address
`http://host.docker.internal:<port>`. The containers resolve this name to this Mac, but the Mac
does not resolve it. Thus you must map the name to 127.0.0.1 when you start Obsidian:

```sh
scripts/dev/containers.sh                   # build, then alices-server on :18788 and bobs-server on :18789
node scripts/dev/setup.ts --containers      # vaults in dev/containers/vaults, and the peering
/Applications/Obsidian.app/Contents/MacOS/Obsidian --user-data-dir=/tmp/obsidian-containers \
  '--host-resolver-rules=MAP host.docker.internal 127.0.0.1'
scripts/dev/containers.sh down              # after the test: removes the two containers and their volumes
```

The different `--user-data-dir` separates this Obsidian from your own. Open the two vaults in it
and do steps F1 to F6.
