import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { buildSync, stop } from 'esbuild';

// The viewer page of web pages (docs/design/web-pages.md, The viewer page). It is
// the same for all snapshots. esbuild bundles its script from viewer/main.ts at
// the first createApp of a process, as for the admin page (admin-page.ts). The
// script is in the page, and the CSP permits only this script by its hash.
//
// The snapshot goes into a frame as a blob: URL. The frame has no
// allow-scripts, no allow-same-origin and no allow-forms. The blob document
// gets the CSP of this page. Thus a snapshot runs no code, sends no form, and
// loads nothing from other hosts.

export interface ViewerPage {
  /** Also for a snapshot that was deleted or that expired, with 410. Then the script shows the message in the language of the reader. */
  html: string;
  csp: string;
}

const STYLE =
  'html,body{margin:0;height:100%}iframe{border:0;width:100%;height:100%;display:block}' +
  '#message{font:16px/1.5 system-ui,sans-serif;max-width:32em;margin:20vh auto 0;padding:0 1em;color:#222}' +
  '@media (prefers-color-scheme:dark){body:not(:has(iframe:not([hidden]))){background:#1e1e1e}#message{color:#ddd}}';

const HEAD =
  '<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">' +
  `<meta name="robots" content="noindex"><title>Vault Collab</title><style>${STYLE}</style>`;

/** The headers of all the answers on /s/…, also of a 410. */
export function pageHeaders(csp: string): Record<string, string> {
  return {
    'content-security-policy': csp,
    'referrer-policy': 'no-referrer',
    'x-robots-tag': 'noindex, nofollow',
    'x-content-type-options': 'nosniff',
    'cache-control': 'no-store',
  };
}

let page: ViewerPage | undefined;

export function viewerPage(): ViewerPage {
  if (page) return page;
  const script = bundle();
  const hash = createHash('sha256').update(script).digest('base64');
  const csp = [
    "default-src 'none'",
    `script-src 'sha256-${hash}'`,
    "style-src 'unsafe-inline'",
    'img-src data:',
    'font-src data:',
    "connect-src 'self'",
    'frame-src blob:',
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; ');
  page = {
    html:
      `<!DOCTYPE html>\n<html><head>${HEAD}</head><body><p id="message"></p>` +
      '<iframe sandbox="allow-popups allow-popups-to-escape-sandbox" title="Page" hidden></iframe>' +
      `<script>${script}</script></body></html>\n`,
    csp,
  };
  return page;
}

function bundle(): string {
  const result = buildSync({
    entryPoints: [fileURLToPath(new URL('./viewer/main.ts', import.meta.url))],
    bundle: true,
    write: false,
    format: 'iife',
    target: 'es2022',
    minify: true,
    legalComments: 'eof',
    logLevel: 'silent',
  });
  void stop();
  const script = result.outputFiles[0]!.text.trim();
  if (/<\/script/i.test(script)) throw new Error('the viewer script contains </script');
  return script;
}
