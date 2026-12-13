// The ignore list in the settings of the plugin (design doc: Ignored files):
// vault paths that this device does not sync in the two directions. The syntax
// and the matcher are the same as for the ignore list of the repo on the
// service.

export { type IgnoreMatcher, ignoreMatcher, ignoreProblems } from '@vault-colab/shared';

/** The default list: the workspace files of the device, which change with each click. */
export function defaultIgnore(configDir: string): string {
  return [`${configDir}/workspace.json`, `${configDir}/workspace-mobile.json`].join('\n');
}
