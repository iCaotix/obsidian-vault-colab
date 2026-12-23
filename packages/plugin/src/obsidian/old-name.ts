import type { DataAdapter } from 'obsidian';
import { type Secrets, TOKENS_SECRET } from '../settings.ts';

// A vault can contain this plugin with its old ID. The data of that plugin is in
// its own folder and in its own keychain entry.

export const OLD_ID = 'vault-colab';
const OLD_TOKENS_SECRET = 'vault-colab-tokens';

/**
 * True if Obsidian also loads the plugin with the old ID. The two must not sync
 * at the same time. The public API has no list of the enabled plugins.
 */
export async function oldPluginEnabled(adapter: DataAdapter, configDir: string): Promise<boolean> {
  const list = `${configDir}/community-plugins.json`;
  if (!(await adapter.exists(`${configDir}/plugins/${OLD_ID}/main.js`)) || !(await adapter.exists(list))) return false;
  try {
    const ids: unknown = JSON.parse(await adapter.read(list));
    return Array.isArray(ids) && ids.includes(OLD_ID);
  } catch {
    return false;
  }
}

/**
 * Moves the data of the plugin with the old ID to this plugin. Without the sync
 * state, the first sync can make conflict copies and bring back deleted notes.
 *
 * data.json moves last. Thus, if Obsidian stops during the move, the next start
 * continues it. If this plugin has its own data.json, the old data can belong to
 * a different account, and nothing moves.
 */
export async function adoptOldPlugin(
  adapter: DataAdapter,
  configDir: string,
  pluginDir: string,
  secrets: Secrets,
): Promise<void> {
  const oldDir = `${configDir}/plugins/${OLD_ID}`;
  if (!(await adapter.exists(`${oldDir}/data.json`)) || (await adapter.exists(`${pluginDir}/data.json`))) return;
  const tokens = secrets.getSecret(OLD_TOKENS_SECRET);
  if (tokens) {
    if (!secrets.getSecret(TOKENS_SECRET)) secrets.setSecret(TOKENS_SECRET, tokens);
    secrets.setSecret(OLD_TOKENS_SECRET, '');
  }
  for (const name of ['state', 'data.json']) {
    if ((await adapter.exists(`${oldDir}/${name}`)) && !(await adapter.exists(`${pluginDir}/${name}`))) {
      await adapter.rename(`${oldDir}/${name}`, `${pluginDir}/${name}`);
    }
  }
}
