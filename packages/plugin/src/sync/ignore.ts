// The ignore list in the plugin's settings (design doc: Ignored files): vault
// paths this device leaves out of sync in both directions. The syntax and the
// matcher are shared with the repo's ignore list on the service.

export { type IgnoreMatcher, ignoreMatcher, ignoreProblems } from '@vault-colab/shared';

/** The default list: the per-device workspace files, which change with every click. */
export function defaultIgnore(configDir: string): string {
  return [`${configDir}/workspace.json`, `${configDir}/workspace-mobile.json`].join('\n');
}
