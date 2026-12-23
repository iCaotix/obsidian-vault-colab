# Releasing the plugin

GitHub builds the releases. A push mirror copies this repo from Gitea to GitHub. Thus devices
can install and update the plugin with [BRAT](https://github.com/TfTHacker/obsidian42-brat).

1. Increase `version` in [packages/plugin/manifest.json](../packages/plugin/manifest.json) and
   commit the file.
2. Add the tag `plugin-<version>` to the commit. Push the tag to Gitea. The mirror copies it
   to GitHub.
3. Wait until [release.yml](../.github/workflows/release.yml) is complete. It compares the tag
   with the manifest, runs the checks and the tests, and builds with `npm run release:plugin`.
   Then it makes a **draft** release with `main.js`, `manifest.json` and `styles.css`.
4. Publish the draft on GitHub. BRAT does not find drafts.

`npm run release:plugin` builds the same files locally, in `packages/plugin/dist/`.

Before a release that changes the messages between the plugin, the service and the peers, read
[Upgrades](design/development.md#upgrades). It tells when to increase the protocol version.

Before a release that changes the sync, the working copy or the shares, run the
[scenario tests](scenario-tests.md) and compare the results with the last run.
