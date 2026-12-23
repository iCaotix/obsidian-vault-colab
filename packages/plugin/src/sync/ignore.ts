export { type IgnoreMatcher, ignoreMatcher, ignoreProblems } from '@vault-collab/shared';

/** The workspace files are different on each device and change with each click. */
export function defaultIgnore(configDir: string): string {
  return [`${configDir}/workspace.json`, `${configDir}/workspace-mobile.json`].join('\n');
}
