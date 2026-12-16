import { createReadStream } from 'node:fs';
import { type Context, Hono } from 'hono';
import { HttpError } from '../errors.ts';
import type { Deps } from '../http/context.ts';
import { STALL_MS, sendStream } from '../http/transfers.ts';
import type { RateLimiter } from '../ratelimit.ts';
import { pageHeaders, viewerPage } from '../viewer-page.ts';
import { slot } from './mounts.ts';

// Web pages for persons without an account (docs/design/web-pages.md). These
// routes need no session. The service gives the same viewer page for all
// snapshots, and the encrypted file. The key is only in the browser.

export function pageRoutes(deps: Deps, limiter: RateLimiter, address: (c: Context) => string) {
  const r = new Hono();
  const { config, snapshots, downloads } = deps;
  const viewer = viewerPage();
  const headers = pageHeaders(viewer.csp);
  const html = { ...headers, 'content-type': 'text/html; charset=utf-8' };

  /** Seconds until the next request is permitted, or 0. */
  const wait = (c: Context) => limiter.take(address(c));

  r.get('/s/:id', async (c) => {
    const seconds = wait(c);
    if (seconds > 0) {
      return c.body('Too many requests. Wait a minute, then load the page again.\n', 429, {
        ...headers,
        'content-type': 'text/plain; charset=utf-8',
        'retry-after': String(seconds),
      });
    }
    const found = await snapshots.readable(c.req.param('id'));
    return c.body(viewer.html, found ? 200 : 410, html);
  });

  r.get('/s/:id/data', async (c) => {
    const seconds = wait(c);
    if (seconds > 0) {
      throw new HttpError(429, 'rate_limited', `too many requests. Try again in ${seconds} s`, {
        retry_after: seconds,
      });
    }
    const found = await snapshots.readable(c.req.param('id'));
    if (!found) throw new HttpError(410, 'gone', 'the page was deleted, or its time ended');
    const data = { ...headers, 'content-type': 'application/octet-stream', 'content-length': String(found.size) };
    if (c.req.method === 'HEAD') return c.body(null, 200, data);
    const done = slot(downloads, `address:${address(c)}`);
    const stream = createReadStream(found.file);
    stream.once('close', done);
    return c.body(sendStream(stream, config.stallMs ?? STALL_MS), 200, data);
  });

  return r;
}
