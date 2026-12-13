// Runs the tests of the Git spike in Node, to find mistakes before they go to a
// phone. The requests use fetch, and the files are in a folder on this Mac.
import type { Test } from '../spike-large/runner.ts';
import { type Disk, memoryDisk } from './libraries.ts';
import { type Env, hostTests, tests } from './tests.ts';

/** The build sets it. */
declare const SERVER: string;

/**
 * With HOST_URL, HOST_USER and HOST_TOKEN in the environment, the tests use
 * that Git host and not the Mac.
 */
export function here(folder: string, host?: { url: string; username: string; token: string }): Test[] {
  // wasm-git looks for a window to find out that it runs in a web page.
  (globalThis as { window?: unknown }).window ??= globalThis;
  const disk: Disk = memoryDisk();
  const env: Env = {
    http: async (r) => {
      const response = await fetch(r.url, { method: r.method, headers: r.headers, body: r.body });
      const body = new Uint8Array(await response.arrayBuffer());
      return { status: response.status, headers: Object.fromEntries(response.headers), body };
    },
    mac: SERVER,
    disk,
    folder: folder.slice(folder.lastIndexOf('/') + 1),
    device: async () => {
      await disk.mkdir(folder.slice(folder.lastIndexOf('/') + 1));
      return { node: true };
    },
    run: Date.now().toString(36),
  };
  return host ? hostTests(env, host) : tests(env);
}
