import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSync, stop } from 'esbuild';

// The admin page (design doc: Accounts, admin page): admin/index.html, its
// style, and one script. esbuild bundles the script from admin/main.tsx, with
// Preact and the shared package. Each process makes the bundle one time, at the
// first createApp, in approximately 10 ms. Thus the service has no build step.
// If the page does not compile, the service stops when it starts.
//
// After the build, esbuild stops. If not, buildSync keeps a worker thread and
// the esbuild process for later calls. These use more than 100 MiB in the
// container with no function.

export interface AdminPage {
  html: Uint8Array;
  css: Uint8Array;
  script: Uint8Array;
}

const dir = new URL('./admin/', import.meta.url);

let page: AdminPage | undefined;

export function adminPage(): AdminPage {
  page ??= {
    html: readFileSync(new URL('index.html', dir)),
    css: readFileSync(new URL('admin.css', dir)),
    script: bundle(),
  };
  return page;
}

/** The folder of lucide-preact with one module for each icon, in all install locations of the package. */
function lucideIcons(): string {
  const main = createRequire(import.meta.url).resolve('lucide-preact'); // …/dist/cjs/lucide-preact.js
  return join(dirname(main), '..', 'esm', 'icons');
}

function bundle(): Uint8Array {
  const result = buildSync({
    entryPoints: [fileURLToPath(new URL('main.tsx', dir))],
    bundle: true,
    write: false,
    // A classic script. It has no imports, and it runs after the page is loaded (defer).
    format: 'iife',
    target: 'es2022',
    jsx: 'automatic',
    jsxImportSource: 'preact',
    minify: true,
    // The ISC notice of Lucide, and all other license comments, at the end of the file.
    legalComments: 'eof',
    logLevel: 'silent',
    // Each icon comes from its own module (admin/icons.ts), never from the package index of all the icons.
    alias: { 'lucide-icons': lucideIcons() },
  });
  void stop();
  return result.outputFiles[0]!.contents;
}
