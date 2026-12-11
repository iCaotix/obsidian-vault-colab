import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';

// The admin page (design doc: Accounts, admin page): admin/index.html, its
// style, and one script that esbuild bundles from admin/main.tsx, Preact and
// the shared package included. The bundle is made once per process, at the
// first createApp, in some 10 ms, so the service has no build step to run: a
// page that does not compile stops the service at startup.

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

function bundle(): Uint8Array {
  const result = buildSync({
    entryPoints: [fileURLToPath(new URL('main.tsx', dir))],
    bundle: true,
    write: false,
    // A classic script: no imports are left, and it runs once the page has loaded (defer).
    format: 'iife',
    target: 'es2022',
    jsx: 'automatic',
    jsxImportSource: 'preact',
    minify: true,
    // Lucide's ISC notice, and any other license comment, at the end of the file.
    legalComments: 'eof',
    logLevel: 'silent',
  });
  return result.outputFiles[0]!.contents;
}
