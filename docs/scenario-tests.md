# Scenario tests in Obsidian

These tests run the plugin in a real Obsidian, with three vaults as three devices, against a
service from this repo. A script starts each sync, so the order of the steps is always the same.
The tests find problems that the automatic tests cannot find: the file functions of Obsidian,
deletions on more than one device, conflicts with exact timing, and speed.

The scenarios come from tests of the plugin Remotely Save. Thus the results show what Vault
Collab does better or worse in the same situations.

Run the tests again after a change to the sync, to the working copy or to the shares, and before
a release with such a change. Then compare the results with the files in
[scripts/scenarios/results](../scripts/scenarios/results). Git shows the differences.

**Contents**

- [The test world](#the-test-world)
- [Running the tests](#running-the-tests)
- [The tests](#the-tests)
- [Results of the last run](#results-of-the-last-run)
- [Findings](#findings)
- [Speed of the first download](#speed-of-the-first-download)
- [Author and co-authors of a save](#author-and-co-authors-of-a-save)
- [Not tested](#not-tested)

## The test world

All the data is in `dev/scenarios/`, which Git ignores. The code is in
[scripts/scenarios](../scripts/scenarios).

| Part | Value |
| --- | --- |
| Service | From `packages/service`, port 8790, data in `dev/scenarios/service`. The service fetches from the Git host at each request (`VAULT_COLLAB_FETCH_INTERVAL_MS=0`). Thus a push from a different Git client shows immediately |
| Git hosts | Local bare repos `dev/scenarios/remotes/alice.git` and `bob.git` |
| Obsidian | A second Obsidian with its own profile (`dev/scenarios/obsidian-profile`) and CDP on port 9334. Your own Obsidian can stay open |
| Devices | `Alice-A` and `Alice-B`: two devices of alice in the vault *Alice*. `Bob`: the recipient of `Projects/Trip`, which he mounts as `Trip` |
| Sample notes | [scripts/scenarios/fixture](../scripts/scenarios/fixture). The setup copies them into `Alice-A` |
| Sync | Automatic sync is off on all devices, and `.obsidian/` is on the ignore list. The script starts each sync with `plugin.auto.host.sync()` |

The scripts:

| File | Function |
| --- | --- |
| `setup.mjs` | Builds the plugin, makes the accounts, repos, vaults and the profile, starts the service and Obsidian, accepts the trust prompt, logs the devices in, and shares `Projects/Trip` with bob |
| `scenarios.mjs` | The 30 scenarios with two devices, in the mode `device` or `share` |
| `extras.mjs` | The extra tests |
| `probe-download.mjs`, `probe-authorship.mjs` | Measurements through the API for [the speed of the first download](#speed-of-the-first-download) and [finding V5](#author-and-co-authors-of-a-save) |
| `lib.mjs` | The vaults over CDP, the service over HTTP, the repos with `git` |
| `service.sh`, `obsidian.sh`, `run.sh` | Start the service, start Obsidian, run the tests |

## Running the tests

```sh
npm run scenarios:setup    # the first time: everything, from an empty dev/scenarios
npm run scenarios          # all tests, about 12 minutes
```

The results go to `scripts/scenarios/results/results-<part>.json`, and the logs go to
`dev/scenarios/logs/`. Each result has `verdict`, `expect` and `observed`. The verdicts:

| Verdict | Meaning |
| --- | --- |
| `ok` | The result is as expected |
| `surprise` | Nothing is lost, but the result is different from what a user expects |
| `loss` | Text or files are lost, or a deleted file comes back |
| `fail` | The test could not complete, or the sync stopped |

Other commands:

```sh
npm run scenarios:plugin                        # after a change to the plugin: build it and load it in the three vaults
scripts/scenarios/run.sh extras                 # only one part: device, share or extras
MODE=share node scripts/scenarios/scenarios.mjs C1 R11   # only some scenarios. The other results stay
node scripts/scenarios/extras.mjs X12
node scripts/scenarios/probe-download.mjs       # the speed probe writes scripts/scenarios/results/probe-download-interval-<ms>.txt
kill $(lsof -t -iTCP:8790 -sTCP:LISTEN)         # stop the service
rm -rf dev/scenarios                            # start again from nothing (stop the service and the test Obsidian first)
```

For the speed probe with the default fetch interval of the service, stop the service and start
it with `FETCH_INTERVAL_MS=60000 scripts/scenarios/service.sh`. The other tests need the
interval 0.

`SCENARIO_DIR`, `SCENARIO_PORT` and `CDP_PORT` change the folder of the data and the two ports.

## The tests

**The 30 scenarios** (`scenarios.mjs`). In the mode `device`, A is `Alice-A` and B is `Alice-B`.
In the mode `share`, A is `Alice-A` in `Projects/Trip`, and B is `Bob` in `Trip`. Thus each change
goes through the share.

| # | Scenario |
| --- | --- |
| P1–P10 | Propagation: create, unusual file names, edit, delete, rename a note and a folder, change only the case, empty folders, a 12 MiB file, a name in decomposed Unicode (NFD) |
| C1–C7b | Conflicts: two edits of the same line in the two orders, edits of different lines, edit against delete in the two orders, the same new name on two devices, edits of the same size at the same moment |
| R1–R12 | Lost state and changes from outside: a device loses its sync state, many changes in one sync, a sync that stops, typing in a live note during a sync, names with `_` and `.`, file times, a device that deletes its files to download them again, and changes and deletions from a different Git client |

**The extra tests** (`extras.mjs`):

| # | Test |
| --- | --- |
| X2 | The service stops while A edits, then starts again |
| X3 | Files of 24 MiB and 30 MiB (the limit is 25 MiB), with a small note in the same sync |
| X4 | The upload of a new 24 MiB file stops (A reloads), B syncs, then A syncs again |
| M2 | B sets "Largest file this device syncs" to 1 MiB after a 2 MiB file synced. Then A changes it |
| X7 | 1,000 notes in 20 folders: first upload, first download, sync without changes, one change |
| X8 | Alice makes the share read-only. Bob edits and deletes. Then the share can be edited again |
| X10 | Two conflicts in one note on the same day, both by alice: the names of the copies |
| X12 | Alice and Bob edit one note. Then Alice saves: the author and the co-author. In a new test world, first save one time. If not, the save also contains the sample notes of Alice |
| X13 | A conflict. B removes the copy, as **Show conflicts** does. Then a second conflict in the same note on the same day |

## Results of the last run

The plugin 0.20.0 on 2026-12-24, on a Mac. The column *Remotely Save* shows the result of the same
scenario with Remotely Save 0.5.25 and S3.

| Test | Device | Share | Remotely Save | |
| --- | --- | --- | --- | --- |
| P1–P7, P9, P10 | ok | ok | ok | |
| P8 | surprise | surprise | surprise | Empty folders do not sync |
| C1, C2 | ok | ok | loss, ok | A conflict copy keeps the second text |
| C3 | ok | ok | | Edits of different lines merge, with no copy |
| C4, C5 | ok | ok | ok | Edit against delete: the edit stays |
| C6 | ok | ok | loss | The same new name: a conflict copy |
| C7 | ok | ok | loss | Edits of the same size at the same moment: the devices agree in 3 of 3 tries |
| C7b | ok | ok | ok | |
| R1 | loss | loss | loss | [V3](#findings): a deleted note comes back |
| R2 | ok | ok | surprise | Lost sync state on A: no conflicts |
| R3 | surprise | surprise | surprise | [V7](#findings) |
| R4 | ok | ok | ok | |
| R5 | ok | ok | surprise | 40 of 89 notes change. There is no protection, and nothing stops |
| R6 | ok | ok | ok | A sync that stops completes later |
| R7 | ok | ok | ok | A live note keeps the typed text and the remote change |
| R8 | ok | ok | surprise | |
| R9 | ok | ok | surprise | The note keeps the time of its last edit |
| R10 | surprise | surprise | surprise | A moves the 3 deleted files into its trash |
| R11 | ok | ok | ok | B holds all the deletions and asks. After **Restore all**, B gets all the files again |
| R12 | surprise | surprise | surprise | [V7](#findings) |

| # | Verdict | Observed |
| --- | --- | --- |
| X2 | ok | While the service is stopped: "Vault Collab ist nicht erreichbar." The local files stay. After the start, B gets the two edits |
| X3 | ok | 24 MiB: complete on B. 30 MiB: skipped with a notice. The small note of the same sync arrives |
| X4 | ok | The upload continues from `uploads/` after the reload. The file is not in the working copy before it is complete. B never gets a part of it |
| M2 | ok | B skips the 2 MiB file with a notice and gets the small note. After the limit is removed, B gets the file |
| X7 | ok | The first download takes 1.3 s: [Speed of the first download](#speed-of-the-first-download) |
| X8 | ok | Read only: the 2 changes of Bob stay on his device, with a notice. After "can edit", they go to Alice |
| X10 | ok | The names of the two copies are different in their time. The three texts stay |
| X12 | **surprise** | Bob is the author and Alice the co-author: [V5](#author-and-co-authors-of-a-save) |
| X13 | ok | The second copy has a new name. B gets a notice for each copy |

**What is better than Remotely Save:** conflicts never lose text. The plugin compares contents,
not times. Thus a lost sync state gives no conflicts (R2), and edits of the same size at the same
moment agree (C7). A transfer that stops continues later, and no device ever gets a part of a
file (R6, X4).

**Deletions:** as Remotely Save, Vault Collab moves a file that a different device deleted into
the trash (R10). Before a device sends many deletions, it asks (R11). Remotely Save stops when
50% of all files changed.

## Findings

The worst first. The column *TODO* links to the item that corrects the finding, or to the reason
why it is accepted.

| # | What happens | Test | TODO |
| --- | --- | --- | --- |
| V3 | **A device without sync state brings back a deleted note.** B lost `state/`, and A deleted a note. B uploaded its copy as a new file, so the note came back on A. The edited note got a conflict copy, so no text was lost. Remotely Save does the same | R1 | [Accepted](design/sync.md#sync-algorithm) |
| V5 | **The author of a save can be the wrong person.** The service counts the full size of each upload, not the size of the change | X12 | [Parked](../TODO.md#count-the-changed-bytes-for-the-author-of-a-save) |
| V7 | **A deletion by a different Git client goes to all devices.** This is the design. `git revert` of the commit restores the files. In the mode `share`, the share pauses, and Bob keeps his copy | R3, R12 | — |
| V9 | **Empty folders do not sync.** Git does not store them | P8 | — |

## Speed of the first download

X7 measures the plugin. `probe-download.mjs` measures the API with the same 1,000 notes of
approximately 520 bytes. The numbers are from one Mac, with the service on the same computer and
the fetch interval 0. The file is `probe-download-interval-0.txt` in
[results](../scripts/scenarios/results).

| Measurement | Time |
| --- | --- |
| First download in the plugin (X7) | 1.3 s |
| 1,000 files in groups of 100 (`GET /mounts/{id}/blobs`) | 0.2 s, 10 requests |
| 1,000 blob requests, one at a time | 41.1 s, 13.1 ms each, with waits after a 429 |
| Upload of 1,000 notes in 20 requests | 10.5 s |

The plugin gets small files in groups ([Downloads](design/sync.md#sync-algorithm)). Each group
is one read of the rate limit of 600 reads in one minute. A read of a blob in the cached tree of
the last working copy uses no lock and no fetch. Thus a download does not wait for the changes of
other devices. Large files still go one by one, in pieces.

## Author and co-authors of a save

[The working copy](design/working-copy.md) gives the rule: the author is "the user who changed
the most bytes of those paths after their last save". For a live note, the service counts the
typed bytes. For a sync, `RepoManager.stage` records the full size of the uploaded content
(`contentSize`), and `recordChange` adds it to the earlier number of that user.

In X12, Alice made a note with 16 bytes. Bob added one line and uploaded 30 bytes. Bob became the
author, and Alice the co-author.

`probe-authorship.mjs`: Alice makes a note of 1,988 bytes. Bob changes one character, three
times. The list of unsaved changes shows 5,964 bytes for Bob and 1,988 bytes for Alice. A save
then gives Bob as the author.

## Not tested

Federation, the sync of `.obsidian/`, live editing with more than two editors or with a lost
connection, automatic sync, a Git host on the network, a phone, and the first download in the
plugin with the default fetch interval.
