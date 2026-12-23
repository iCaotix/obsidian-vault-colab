import { createHash } from 'node:crypto';
import { readdirSync } from 'node:fs';
import {
  appendFile,
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  truncate,
  writeFile,
} from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type AdminSnapshots,
  LIMITS,
  type MeResponse,
  newSnapshotKey,
  openSnapshot,
  type SnapshotInfo,
  type SnapshotShare,
  sealSnapshot,
} from '@vault-collab/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Db } from '../src/db.ts';
import { Snapshots } from '../src/snapshots.ts';
import { UPLOAD_TTL_MS } from '../src/uploads.ts';
import { b64, removeRoot, type Service, until, useService } from './service.ts';

// docs/design/web-pages.md.

const MIB = 1024 * 1024;
const SHARE: SnapshotShare = { key: newSnapshotKey(), title: 'Trip', path: null, vault_id: null };

const send = (s: Service, who: string, id: string, offset: number, bytes: Uint8Array<ArrayBuffer>) =>
  s.app.request(`/snapshots/${id}/data?offset=${offset}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${s.tokens[who]}`, 'content-type': 'application/octet-stream' },
    body: bytes,
  });

/** Creates a snapshot and sends all its bytes in pieces. */
async function upload(
  s: Service,
  who: string,
  file: Uint8Array<ArrayBuffer>,
  expiresDays: number | null = 7,
): Promise<string> {
  const { id } = await s.ok<SnapshotInfo>(who, 'POST', '/snapshots', {
    size_bytes: file.byteLength,
    expires_days: expiresDays,
    share: SHARE,
  });
  for (let offset = 0; offset < file.byteLength; ) {
    const res = await send(s, who, id, offset, file.subarray(offset, offset + LIMITS.pieceBytes));
    expect(res.status).toBe(200);
    offset = ((await res.json()) as { received: number }).received;
  }
  return id;
}

const random = (n: number): Uint8Array<ArrayBuffer> => {
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i += 65_536) crypto.getRandomValues(out.subarray(i, i + 65_536));
  return out;
};

describe('web pages', () => {
  const s = useService({ people: ['anna', 'bob'] });

  it('keep an encrypted page that a person without an account can open with the key', async () => {
    const key = newSnapshotKey();
    const html = '<!DOCTYPE html><html><head><title>Trip</title></head><body><p>Plan</p></body></html>';
    const sealed = await sealSnapshot(html, key);
    const id = await upload(s, 'anna', sealed);

    const me = await s.ok<MeResponse>('anna', 'GET', '/me');
    expect(me.snapshots?.map((p) => p.id)).toEqual([id]);
    expect(me.snapshots?.[0]?.size_bytes).toBe(sealed.byteLength);
    expect(me.limits.max_snapshot_bytes).toBeGreaterThan(0);
    expect((await s.ok<MeResponse>('bob', 'GET', '/me')).snapshots).toEqual([]);

    const page = await s.app.request(`/s/${id}`);
    expect(page.status).toBe(200);
    expect(page.headers.get('content-type')).toContain('text/html');
    expect(page.headers.get('referrer-policy')).toBe('no-referrer');
    expect(page.headers.get('x-robots-tag')).toContain('noindex');
    expect(page.headers.get('cache-control')).toBe('no-store');
    expect(await page.text()).not.toContain('Plan');

    const data = await s.app.request(`/s/${id}/data`);
    expect(data.status).toBe(200);
    expect(data.headers.get('content-type')).toBe('application/octet-stream');
    const bytes = new Uint8Array(await data.arrayBuffer());
    expect(bytes).toEqual(sealed);
    expect(await openSnapshot(bytes, key)).toBe(html);
  });

  it('give a viewer page that runs only its own script and puts the page into a sandboxed frame', async () => {
    const id = await upload(s, 'anna', await sealSnapshot('<p>x</p>', newSnapshotKey()));
    const res = await s.app.request(`/s/${id}`);
    const csp = res.headers.get('content-security-policy') ?? '';
    const html = await res.text();
    const script = /<script>([\s\S]*)<\/script>/.exec(html)?.[1] ?? '';
    const hash = createHash('sha256').update(script).digest('base64');
    expect(csp).toContain(`script-src 'sha256-${hash}'`);
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain('img-src data:');
    expect(csp).toContain('font-src data:');
    expect(csp).toContain('frame-src blob:');
    expect(csp).toContain("form-action 'none'");
    expect(csp).not.toMatch(/script-src[^;]*unsafe/);
    const sandbox = /<iframe sandbox="([^"]*)"/.exec(html)?.[1];
    expect(sandbox?.split(' ').sort()).toEqual(['allow-popups', 'allow-popups-to-escape-sandbox']);
    expect(html.match(/<script/g)).toHaveLength(1);
  });

  it('accept pieces only in sequence, and show a page only when all its bytes are here', async () => {
    const file = random(LIMITS.pieceBytes + 1000);
    const { id } = await s.ok<SnapshotInfo>('anna', 'POST', '/snapshots', {
      size_bytes: file.byteLength,
      expires_days: 1,
      share: SHARE,
    });
    expect((await s.app.request(`/s/${id}`)).status).toBe(410);
    const wrong = await send(s, 'anna', id, 10, file.subarray(10, 20));
    expect(wrong.status).toBe(409);
    expect(await wrong.json()).toMatchObject({ error: 'upload_offset', received: 0 });

    const first = await send(s, 'anna', id, 0, file.subarray(0, LIMITS.pieceBytes));
    expect(await first.json()).toEqual({ received: LIMITS.pieceBytes });
    expect((await s.app.request(`/s/${id}/data`)).status).toBe(410);
    expect((await s.ok<MeResponse>('anna', 'GET', '/me')).snapshots?.some((p) => p.id === id)).toBe(false);

    // A piece larger than the rest of the file.
    const tooLong = await send(s, 'anna', id, LIMITS.pieceBytes, file.subarray(LIMITS.pieceBytes - 10));
    expect(tooLong.status).toBe(413);
    // A different user cannot add to it.
    expect((await send(s, 'bob', id, LIMITS.pieceBytes, file.subarray(LIMITS.pieceBytes))).status).toBe(404);

    const last = await send(s, 'anna', id, LIMITS.pieceBytes, file.subarray(LIMITS.pieceBytes));
    expect(await last.json()).toEqual({ received: file.byteLength });
    expect(new Uint8Array(await (await s.app.request(`/s/${id}/data`)).arrayBuffer())).toEqual(file);
  });

  it('reject a page that is too large, and pages above the quota of the user', async () => {
    const r = await s.call<{ error: string }>('bob', 'POST', '/snapshots', {
      size_bytes: 51 * MIB,
      expires_days: null,
      share: SHARE,
    });
    expect(r.status).toBe(413);
    expect(r.json.error).toBe('snapshot_too_large');
    const sizes = [];
    for (let i = 0; i < 10; i++)
      sizes.push(
        (await s.call('bob', 'POST', '/snapshots', { size_bytes: 50 * MIB, expires_days: 1, share: SHARE })).status,
      );
    expect(sizes).toEqual([201, 201, 201, 201, 201, 201, 201, 201, 201, 201]);
    const full = await s.call<{ error: string }>('bob', 'POST', '/snapshots', {
      size_bytes: 1,
      expires_days: 1,
      share: SHARE,
    });
    expect(full.status).toBe(409);
    expect(full.json.error).toBe('snapshot_quota');
  });

  it('reject bad requests, and requests without a session', async () => {
    expect((await s.call(null, 'POST', '/snapshots', { size_bytes: 10, expires_days: 1, share: SHARE })).status).toBe(
      401,
    );
    for (const body of [
      { size_bytes: 0, expires_days: 1, share: SHARE },
      { size_bytes: 10, expires_days: 0, share: SHARE },
      { size_bytes: 10, share: SHARE },
      { size_bytes: 10, expires_days: 1 },
      { size_bytes: 10, expires_days: 1, share: { ...SHARE, key: 'short' } },
      { size_bytes: 1.5, expires_days: 1, share: SHARE },
    ]) {
      expect((await s.call('anna', 'POST', '/snapshots', body)).status, JSON.stringify(body)).toBe(400);
    }
    expect((await s.app.request('/s/not-an-id')).status).toBe(410);
    expect((await s.app.request('/s/AAAAAAAAAAAAAAAAAAAAAA/data')).status).toBe(410);
  });

  it('can be deleted by their user and by the admin, and by no other user', async () => {
    const mine = await upload(s, 'anna', random(100));
    const other = await upload(s, 'anna', random(100));
    expect((await s.call('bob', 'DELETE', `/snapshots/${mine}`)).status).toBe(404);
    expect((await s.call('anna', 'DELETE', `/admin/snapshots/${mine}`)).status).toBe(403);
    expect((await s.call('anna', 'DELETE', `/snapshots/${mine}`)).status).toBe(204);
    expect((await s.app.request(`/s/${mine}`)).status).toBe(410);
    expect((await s.app.request(`/s/${mine}/data`)).status).toBe(410);

    const { pages: all } = await s.ok<AdminSnapshots>('admin', 'GET', '/admin/snapshots');
    expect(all.find((p) => p.id === other)?.username).toBe('anna');
    expect(all.some((p) => p.id === mine)).toBe(false);
    expect((await s.call('anna', 'GET', '/admin/snapshots')).status).toBe(403);
    expect((await s.call('admin', 'DELETE', `/admin/snapshots/${other}`)).status).toBe(204);
    expect((await s.app.request(`/s/${other}`)).status).toBe(410);
    expect((await s.call('admin', 'DELETE', `/admin/snapshots/${other}`)).status).toBe(404);
  });

  it('are deleted with the account of their user', async () => {
    await s.register('carl');
    const id = await upload(s, 'carl', random(100));
    const carl = (await s.ok<{ id: number; username: string }[]>('admin', 'GET', '/admin/users')).find(
      (u) => u.username === 'carl',
    )!.id;
    await s.ok('admin', 'POST', `/admin/users/${carl}/disable`);
    await s.ok('admin', 'DELETE', `/admin/users/${carl}`);
    expect((await s.app.request(`/s/${id}`)).status).toBe(410);
    expect(await readdir(join(s.root, 'snapshots'))).toContain(id);
    await s.parts.snapshots.sweep();
    expect(await readdir(join(s.root, 'snapshots'))).not.toContain(id);
  });
});

describe('the update of a web page', () => {
  const s = useService({ people: ['anna', 'bob'], config: { snapshotQuotaBytes: 12 * MIB } });
  const bytesOf = async (id: string) => new Uint8Array(await (await s.app.request(`/s/${id}/data`)).arrayBuffer());
  const pages = async (who: string) => (await s.ok<MeResponse>(who, 'GET', '/me')).snapshots;
  const startUpdate = (id: string, size: number, who = 'anna') =>
    s.call<SnapshotInfo & { error: string }>(who, 'POST', `/snapshots/${id}/update`, { size_bytes: size });

  it('replaces the content behind the same link after its last piece, and keeps the time of deletion', async () => {
    const key = newSnapshotKey();
    const id = await upload(s, 'anna', await sealSnapshot('<p>old</p>', key));
    const [before] = await pages('anna');
    expect(before?.updated_at).toBeNull();
    const file = random(LIMITS.pieceBytes + 1000);
    const update = await startUpdate(id, file.byteLength);
    expect(update.status).toBe(201);
    expect(update.json.id).not.toBe(id);

    expect((await send(s, 'anna', update.json.id, 0, file.subarray(0, LIMITS.pieceBytes))).status).toBe(200);
    expect(await openSnapshot(await bytesOf(id), key)).toBe('<p>old</p>');
    expect(await pages('anna')).toEqual([before]);
    expect((await s.app.request(`/s/${update.json.id}/data`)).status).toBe(410);

    const last = await send(s, 'anna', update.json.id, LIMITS.pieceBytes, file.subarray(LIMITS.pieceBytes));
    expect(await last.json()).toEqual({ received: file.byteLength });
    expect(await bytesOf(id)).toEqual(file);
    const after = await pages('anna');
    expect(after).toEqual([{ ...before, size_bytes: file.byteLength, updated_at: expect.any(String) }]);
    expect((await s.app.request(`/s/${update.json.id}/data`)).status).toBe(410);
    expect(await readdir(join(s.root, 'snapshots'))).toEqual([id]);

    // The answer to the last piece was lost. The device sends the piece again and gets the correct position.
    const again = await send(s, 'anna', update.json.id, LIMITS.pieceBytes, file.subarray(LIMITS.pieceBytes));
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ error: 'upload_offset', received: file.byteLength });
    expect((await send(s, 'bob', update.json.id, 0, file.subarray(0, 10))).status).toBe(404);
    await s.ok('anna', 'DELETE', `/snapshots/${id}`);
  });

  it('gives the key, the title and the path only to the user of the page, and stores them encrypted', async () => {
    const vault = await s.ok<{ id: number }>('anna', 'POST', '/vaults', { name: 'Notes' });
    const share = { key: newSnapshotKey(), title: 'Secret plan', path: 'Trip/Secret plan.md', vault_id: vault.id };
    const page = await s.ok<SnapshotInfo>('anna', 'POST', '/snapshots', { size_bytes: 5, expires_days: 1, share });
    expect(page).not.toHaveProperty('share');
    await send(s, 'anna', page.id, 0, random(5));
    const shareOf = async () => (await pages('anna')).find((p) => p.id === page.id)?.share;
    expect(await shareOf()).toEqual(share);
    expect(JSON.stringify(await s.ok('admin', 'GET', '/admin/snapshots'))).not.toMatch(/Secret|share/);
    const stored = s.db.get<{ share_enc: Uint8Array }>('SELECT share_enc FROM snapshots WHERE id = ?', page.id)!;
    expect(Buffer.from(stored.share_enc).toString('latin1')).not.toMatch(/Secret|title/);

    // An update keeps them, and a device can change them, for example after a rename.
    const update = (await startUpdate(page.id, 3)).json.id;
    await send(s, 'anna', update, 0, random(3));
    expect(await shareOf()).toEqual(share);
    const moved = { ...share, title: 'Plan', path: 'Plan.md' };
    const put = (who: string, body: unknown) => s.call(who, 'PUT', `/snapshots/${page.id}/share`, body);
    expect((await put('anna', moved)).status).toBe(204);
    expect(await shareOf()).toEqual(moved);
    expect((await put('bob', { ...moved, vault_id: null })).status).toBe(404);
    const bobs = await s.ok<{ id: number }>('bob', 'POST', '/vaults', { name: 'Notes' });
    expect((await put('anna', { ...moved, vault_id: bobs.id })).status).toBe(404);
    expect((await put('anna', { ...moved, key: 'x' })).status).toBe(400);
    expect(await shareOf()).toEqual(moved);

    // Without its vault, or with a different master key, the page stays in the list.
    await s.ok('anna', 'DELETE', `/vaults/${vault.id}`);
    expect(await shareOf()).toEqual({ ...moved, vault_id: null });
    s.db.run('UPDATE snapshots SET share_enc = ? WHERE id = ?', Buffer.alloc(60), page.id);
    expect(await shareOf()).toBeNull();
    await s.ok('anna', 'DELETE', `/snapshots/${page.id}`);
  });

  it('is only for the user of a complete page', async () => {
    const id = await upload(s, 'anna', random(100));
    expect((await startUpdate(id, 10, 'bob')).status).toBe(404);
    expect((await startUpdate('AAAAAAAAAAAAAAAAAAAAAA', 10)).status).toBe(404);
    expect((await startUpdate(id, 0)).status).toBe(400);
    const unfinished = await s.ok<SnapshotInfo>('anna', 'POST', '/snapshots', {
      size_bytes: 10,
      expires_days: 1,
      share: SHARE,
    });
    expect((await startUpdate(unfinished.id, 10)).status).toBe(404);
    const update = await startUpdate(id, 10);
    expect((await startUpdate(update.json.id, 10)).status).toBe(404);
    await s.ok('anna', 'DELETE', `/snapshots/${unfinished.id}`);
    await s.ok('anna', 'DELETE', `/snapshots/${id}`);
  });

  it('counts in the quota in place of the old content', async () => {
    const id = await upload(s, 'bob', random(8 * MIB));
    expect((await startUpdate(id, 13 * MIB, 'bob')).json.error).toBe('snapshot_quota');
    const update = await startUpdate(id, 10 * MIB, 'bob');
    expect(update.status).toBe(201);
    // The update in progress counts for other pages, and for the admin.
    expect((await s.ok<AdminSnapshots>('admin', 'GET', '/admin/snapshots')).usage).toEqual([
      { username: 'bob', bytes: 18 * MIB },
    ]);
    const other = await s.call<{ error: string }>('bob', 'POST', '/snapshots', {
      size_bytes: MIB,
      expires_days: 1,
      share: SHARE,
    });
    expect(other.json.error).toBe('snapshot_quota');
    await s.ok('bob', 'DELETE', `/snapshots/${update.json.id}`);
    expect(await bytesOf(id)).toHaveLength(8 * MIB);
    await s.ok('bob', 'DELETE', `/snapshots/${id}`);
  });

  it('stops when a newer update starts or the page is deleted, and leaves no file', async () => {
    const id = await upload(s, 'anna', random(100));
    const file = random(20);
    const first = (await startUpdate(id, 20)).json.id;
    expect((await send(s, 'anna', first, 0, file.subarray(0, 10))).status).toBe(200);
    const second = (await startUpdate(id, 20)).json.id;
    expect((await send(s, 'anna', first, 10, file.subarray(10))).status).toBe(404);
    expect((await send(s, 'anna', second, 0, file.subarray(0, 10))).status).toBe(200);
    expect((await readdir(join(s.root, 'snapshots'))).sort()).toEqual([id, second].sort());

    await s.ok('anna', 'DELETE', `/snapshots/${id}`);
    expect((await send(s, 'anna', second, 10, file.subarray(10))).status).toBe(404);
    await s.parts.snapshots.sweep();
    expect(await readdir(join(s.root, 'snapshots'))).toEqual([]);
  });

  it('gives each reader the full old file or the full new file', async () => {
    const files = Array.from({ length: 12 }, (_, i) => random(MIB + i * 1000));
    const id = await upload(s, 'anna', files[0]!);
    const sizes = new Set(files.map((f) => f.byteLength));
    let done = false;
    const readers = Array.from({ length: 4 }, async () => {
      let views = 0;
      while (!done) {
        const found = await s.parts.snapshots.open(id);
        expect(found).not.toBeNull();
        expect(sizes.has(found!.size)).toBe(true);
        const content = await found!.handle.readFile();
        await found!.handle.close();
        expect(files.some((f) => content.equals(f))).toBe(true);
        expect(await s.parts.snapshots.readable(id)).toBe(true);
        views++;
      }
      return views;
    });
    for (const file of files.slice(1)) {
      const update = await startUpdate(id, file.byteLength);
      expect((await send(s, 'anna', update.json.id, 0, file)).status).toBe(200);
    }
    done = true;
    for (const views of await Promise.all(readers)) expect(views).toBeGreaterThan(0);
    expect(await bytesOf(id)).toEqual(files.at(-1));
  });
});

describe('web pages without a session', () => {
  const s = useService({
    people: ['anna'],
    config: { rateLimits: { loginsPerMinute: 1000, pageRequestsPerMinute: 3 } },
  });

  it('have a rate limit for each client address', async () => {
    const id = await upload(s, 'anna', await sealSnapshot('<p>x</p>', newSnapshotKey()));
    const statuses = [];
    for (let i = 0; i < 4; i++) statuses.push((await s.app.request(`/s/${id}`)).status);
    expect(statuses).toEqual([200, 200, 200, 429]);
    const data = await s.app.request(`/s/${id}/data`);
    expect(data.status).toBe(429);
    expect(data.headers.get('retry-after')).toBeTruthy();
  });
});

describe('web pages that the admin turned off', () => {
  const s = useService({ people: ['anna'], config: { snapshotQuotaBytes: 0 } });

  it('are rejected', async () => {
    const r = await s.call<{ error: string }>('anna', 'POST', '/snapshots', {
      size_bytes: 1,
      expires_days: 1,
      share: SHARE,
    });
    expect(r.status).toBe(403);
    expect(r.json.error).toBe('pages_off');
    expect((await s.ok<MeResponse>('anna', 'GET', '/me')).limits.snapshot_quota_bytes).toBe(0);
  });
});

describe('Snapshots', () => {
  it('deletes expired pages, unfinished pages and files without a page', async () => {
    const root = await mkdtemp(join(tmpdir(), 'vault-collab-pages-'));
    try {
      const db = new Db(join(root, 'db.sqlite'));
      const anna = db.run(
        "INSERT INTO users (username, password_hash, author_name, author_email, created_at) VALUES ('anna', '', 'Anna', 'a@x', '2026-01-01')",
      ).id;
      let t = Date.parse('2026-12-01T00:00:00Z');
      const pages = new Snapshots(db, join(root, 'snapshots'), Buffer.alloc(32, 7), () => t);
      const limits = { maxBytes: MIB, quotaBytes: 10 * MIB };
      const body = async function* () {
        yield new Uint8Array(10);
      };
      const day = pages.create(anna, 10, 1, SHARE, limits);
      const never = pages.create(anna, 10, null, SHARE, limits);
      const unfinished = pages.create(anna, 10, null, SHARE, limits);
      expect(await pages.receive(day.id, anna, 0, body())).toBe(10);
      expect(await pages.receive(never.id, anna, 0, body())).toBe(10);
      await writeFile(join(root, 'snapshots', 'stray'), 'x');
      expect(day.expires_at).toBe('2026-12-02T00:00:00.000Z');
      expect(never.expires_at).toBeNull();

      t += UPLOAD_TTL_MS + 1000;
      await pages.sweep();
      expect(await pages.readable(day.id)).toBe(true);
      expect((await readdir(join(root, 'snapshots'))).sort()).toEqual([day.id, never.id].sort());
      expect(pages.of(anna).map((p) => p.id)).not.toContain(unfinished.id);

      t = Date.parse('2026-12-02T00:00:00Z');
      // Expired before the sweep: no longer readable.
      expect(await pages.readable(day.id)).toBe(false);
      expect(pages.of(anna).map((p) => p.id)).toEqual([never.id]);
      await pages.sweep();
      expect(await readdir(join(root, 'snapshots'))).toEqual([never.id]);

      // An upload that takes longer than the time limit, with less than that time between its pieces.
      const slow = pages.create(anna, 40, null, SHARE, limits);
      for (let offset = 0; offset < 40; offset += 10) {
        t += UPLOAD_TTL_MS - 1000;
        await pages.sweep();
        expect(await pages.receive(slow.id, anna, offset, body())).toBe(offset + 10);
      }
      expect(await pages.readable(slow.id)).toBe(true);
      const stopped = pages.create(anna, 20, null, SHARE, limits);
      t += UPLOAD_TTL_MS - 1000;
      await pages.receive(stopped.id, anna, 0, body());
      t += UPLOAD_TTL_MS + 1000;
      await pages.sweep();
      await expect(pages.receive(stopped.id, anna, 10, body())).rejects.toMatchObject({ status: 404 });
      expect((await readdir(join(root, 'snapshots'))).sort()).toEqual([never.id, slow.id].sort());

      // A restored database without the files.
      await removeRoot(join(root, 'snapshots'));
      await pages.sweep();
      expect(pages.of(anna)).toEqual([]);
      db.close();
    } finally {
      await removeRoot(root);
    }
  });
});

describe('web pages with hostile clients and odd timing', () => {
  const s = useService({
    people: ['anna'],
    serve: {},
    config: {
      stallMs: 400,
      trustProxy: true,
      rateLimits: { loginsPerMinute: 1000, pageRequestsPerMinute: 100_000 },
    },
  });
  afterEach(() => vi.restoreAllMocks());

  /** Sends `text` on a new connection. Resolves to all that the service sent when the connection closes. */
  function connect(text: string | Buffer) {
    const socket = net.connect(Number(new URL(s.url).port), '127.0.0.1');
    socket.on('error', () => {});
    let out = Buffer.alloc(0);
    socket.on('data', (d) => {
      out = Buffer.concat([out, d]);
    });
    socket.on('connect', () => socket.write(text));
    const closed = new Promise<Buffer>((resolve) => socket.on('close', () => resolve(out)));
    return { socket, closed };
  }
  const get = (path: string, close = true, from = '192.0.2.1') =>
    `GET ${path} HTTP/1.1\r\nHost: x\r\nX-Forwarded-For: ${from}\r\n${close ? 'Connection: close\r\n' : ''}\r\n`;
  const status = (answer: Buffer) => Number(/^HTTP\/1\.1 (\d{3})/.exec(answer.toString('latin1'))?.[1]);
  const healthy = async () => (await fetch(`${s.url}/healthz`)).status === 200;
  const openFiles = () => readdirSync('/dev/fd').length;
  const fileOf = (id: string) => join(s.root, 'snapshots', id);
  const piece = (id: string, offset: number, body: BodyInit) =>
    fetch(`${s.url}/snapshots/${id}/data?offset=${offset}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${s.tokens.anna}` },
      body,
    });
  const download = async (id: string) => {
    const res = await fetch(`${s.url}/s/${id}/data`);
    return [res.status, (await res.arrayBuffer()).byteLength];
  };

  it('answer odd addresses without an error, and send a link with a slash at its end to the viewer', async () => {
    const id = await upload(s, 'anna', random(100));
    for (const path of [
      '/s/%',
      '/s/%ZZ/data',
      '/s/%E0%A4%A',
      '/s/%00/data',
      `/s/${'a'.repeat(6000)}`,
      '/s/..%2F..%2Fdb.sqlite/data',
      '/s/..%2Fsnapshots/data',
    ]) {
      expect(status(await connect(get(path)).closed), path).toBe(410);
    }
    const slash = await fetch(`${s.url}/s/${id}/`, { redirect: 'manual' });
    expect(slash.status).toBe(301);
    expect(slash.headers.get('location')).toBe(`/s/${id}`);
    const odd = await fetch(`${s.url}/s/%2F%2Fother.example/`, { redirect: 'manual' });
    expect(odd.headers.get('location')).toBe('/s/%2F%2Fother.example');
    expect(await healthy()).toBe(true);
  });

  it('give 410 for a file that is missing, a folder, or a different size, and never more bytes than content-length', async () => {
    const missing = await upload(s, 'anna', random(100));
    await rm(fileOf(missing));
    const folder = await upload(s, 'anna', random(100));
    await rm(fileOf(folder));
    await mkdir(fileOf(folder));
    const longer = await upload(s, 'anna', random(100));
    await appendFile(fileOf(longer), 'x');
    const shorter = await upload(s, 'anna', random(100));
    await truncate(fileOf(shorter), 99);
    for (const id of [missing, folder, longer, shorter]) {
      expect((await fetch(`${s.url}/s/${id}`)).status).toBe(410);
      expect((await fetch(`${s.url}/s/${id}/data`)).status).toBe(410);
    }

    // The file becomes longer after the service opened it.
    const grows = await upload(s, 'anna', random(1000));
    const open = s.parts.snapshots.open.bind(s.parts.snapshots);
    vi.spyOn(s.parts.snapshots, 'open').mockImplementation(async (id) => {
      const found = await open(id);
      await appendFile(fileOf(id), Buffer.alloc(MIB));
      return found;
    });
    const answer = await connect(get(`/s/${grows}/data`)).closed;
    const body = answer.subarray(answer.indexOf('\r\n\r\n') + 4);
    expect(body.byteLength).toBe(1000);
    expect(await healthy()).toBe(true);
  });

  it('end a download whose file becomes shorter, and continue', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const id = await upload(s, 'anna', random(9 * MIB));
    const res = await fetch(`${s.url}/s/${id}/data`);
    await truncate(fileOf(id), 1000);
    await expect(res.arrayBuffer()).rejects.toThrow();
    expect(await healthy()).toBe(true);
  });

  it('free the download slots and the files after aborted, stalled and HEAD requests', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'info').mockImplementation(() => {});
    const size = 9 * MIB;
    const id = await upload(s, 'anna', random(size));
    const before = openFiles();
    // Clients that go away at different times: before the answer, during the answer, and with a delay.
    await Promise.all(
      Array.from({ length: 60 }, (_, i) => {
        const c = connect(get(`/s/${id}/data`, false));
        c.socket.on('connect', () => {
          if (i % 3 === 0) process.nextTick(() => c.socket.resetAndDestroy());
          else if (i % 3 === 1) setImmediate(() => c.socket.resetAndDestroy());
          else setTimeout(() => c.socket.resetAndDestroy(), 5 + (i % 7) * 4);
        });
        return c.closed;
      }),
    );
    for (let i = 0; i < 30; i++) await fetch(`${s.url}/s/${id}/data`, { method: 'HEAD' });
    // Readers that never read. They keep all the slots of this address until the time without progress ends.
    const stalled = Array.from({ length: 6 }, () => {
      const c = connect(get(`/s/${id}/data`, false));
      c.socket.pause();
      return c;
    });
    // A request from the same address. A fetch comes from a different address.
    const sameAddress = async () => status(await connect(get(`/s/${id}/data`)).closed);
    expect(await until(async () => (await sameAddress()) === 429)).toBe(true);
    expect(await until(async () => (await sameAddress()) === 200)).toBe(true);
    for (const c of stalled) c.socket.destroy();

    const all = await Promise.all(Array.from({ length: 6 }, () => download(id)));
    expect(all).toEqual(Array.from({ length: 6 }, () => [200, size]));
    // A few sockets of fetch can stay open for the next request.
    expect(await until(() => openFiles() <= before + 8)).toBe(true);
  });

  it('do not take the download slots of the users', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const id = await upload(s, 'anna', random(9 * MIB));
    const { mount } = await s.vaultWithRepo('admin', 'Blobs');
    await s.ok('admin', 'POST', `/mounts/${mount}/changes`, {
      changes: [{ op: 'create', path: 'a.md', content: b64('text') }],
    });
    const sha = await s.sha('admin', mount, 'a.md');
    // Two addresses take all the slots of the readers, until the time without progress ends.
    const stalled = Array.from({ length: 12 }, (_, i) => {
      const c = connect(get(`/s/${id}/data`, false, `192.0.2.${i % 2}`));
      c.socket.pause();
      return c;
    });
    expect(await until(async () => (await fetch(`${s.url}/s/${id}/data`)).status === 429)).toBe(true);
    const blob = await fetch(`${s.url}/mounts/${mount}/blob/${sha}`, {
      headers: { authorization: `Bearer ${s.tokens.admin}` },
    });
    expect(blob.status).toBe(200);
    expect(await blob.text()).toBe('text');
    for (const c of stalled) c.socket.destroy();
  });

  it('continue an upload after pieces that were cut off, that stalled or that were not valid', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const file = random(LIMITS.pieceBytes + 1000);
    const { id } = await s.ok<SnapshotInfo>('anna', 'POST', '/snapshots', {
      size_bytes: file.byteLength,
      expires_days: 1,
      share: SHARE,
    });
    const auth = `Authorization: Bearer ${s.tokens.anna}\r\n`;
    const post = (query: string, headers: string, body: Buffer | string = '') =>
      Buffer.concat([
        Buffer.from(`POST /snapshots/${id}/data?${query} HTTP/1.1\r\nHost: x\r\n${auth}${headers}\r\n`),
        Buffer.from(body),
      ]);
    await Promise.all(
      Array.from({ length: 10 }, (_, i) => {
        const c = connect(post('offset=0', `Content-Length: ${MIB}\r\n`, Buffer.from(file.subarray(0, i * 10_000))));
        setTimeout(() => c.socket.resetAndDestroy(), 20 + i * 5);
        return c.closed;
      }),
    );
    const stall = await connect(post('offset=0', 'Transfer-Encoding: chunked\r\n', '5\r\nhello\r\n')).closed;
    expect(status(stall)).toBe(408);
    const framing = 'Transfer-Encoding: chunked\r\nConnection: close\r\n';
    expect(status(await connect(post('offset=0', framing, 'ZZ\r\nhello\r\n0\r\n\r\n')).closed)).toBe(400);
    for (const query of ['', 'offset=-1', 'offset=abc', 'offset=1e3', 'offset=%ZZ', `offset=${'9'.repeat(30)}`]) {
      const answer = await connect(post(query, 'Content-Length: 3\r\nConnection: close\r\n', 'abc')).closed;
      expect(status(answer), query).toBe(400);
    }
    expect(status(await connect(post('offset=0', 'Content-Length: 0\r\nConnection: close\r\n')).closed)).toBe(400);

    // Two devices send the first piece at the same time. One of them gets the correct position.
    const both = await Promise.all([0, 1].map(() => piece(id, 0, file.subarray(0, LIMITS.pieceBytes))));
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    const last = await piece(id, LIMITS.pieceBytes, file.subarray(LIMITS.pieceBytes));
    expect(await last.json()).toEqual({ received: file.byteLength });
    expect(new Uint8Array(await (await fetch(`${s.url}/s/${id}/data`)).arrayBuffer())).toEqual(file);
    expect(await healthy()).toBe(true);
  });

  it('keep the file correct when the bytes of a failed piece stay in it', async () => {
    const file = random(20);
    const { id } = await s.ok<SnapshotInfo>('anna', 'POST', '/snapshots', {
      size_bytes: 20,
      expires_days: 1,
      share: SHARE,
    });
    await piece(id, 0, file.subarray(0, 10));
    await appendFile(fileOf(id), 'xxxxx');
    expect(await (await piece(id, 10, file.subarray(10))).json()).toEqual({ received: 20 });
    expect(new Uint8Array(await readFile(fileOf(id)))).toEqual(file);
  });

  it('stop an upload when its page is deleted during a piece, and leave no file', async () => {
    const { id } = await s.ok<SnapshotInfo>('anna', 'POST', '/snapshots', {
      size_bytes: 3 * MIB,
      expires_days: 1,
      share: SHARE,
    });
    const c = connect(
      Buffer.concat([
        Buffer.from(
          `POST /snapshots/${id}/data?offset=0 HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${s.tokens.anna}\r\n` +
            `Content-Length: ${MIB}\r\nConnection: close\r\n\r\n`,
        ),
        Buffer.alloc(1000),
      ]),
    );
    await new Promise((r) => setTimeout(r, 100));
    expect((await s.call('anna', 'DELETE', `/snapshots/${id}`)).status).toBe(204);
    c.socket.write(Buffer.alloc(MIB - 1000));
    expect(status(await c.closed)).toBeLessThan(500);
    expect((await piece(id, MIB, new Uint8Array(10))).status).toBe(404);
    await s.parts.snapshots.sweep();
    expect(await readdir(join(s.root, 'snapshots'))).not.toContain(id);
  });

  it('survive many views, downloads, deletes and sweeps at the same time', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    const ids: string[] = [];
    for (let i = 0; i < 6; i++) ids.push(await upload(s, 'anna', random(2 * MIB)));
    const statuses = await Promise.all(
      Array.from({ length: 120 }, async (_, i) => {
        const id = ids[i % ids.length]!;
        if (i % 20 === 7) return (await s.call('anna', 'DELETE', `/snapshots/${id}`)).status;
        if (i % 30 === 11) return s.parts.snapshots.sweep().then(() => 200);
        const res = await fetch(`${s.url}/s/${id}${i % 2 ? '/data' : ''}`, { method: i % 5 ? 'GET' : 'HEAD' });
        await res.arrayBuffer().catch(() => undefined);
        return res.status;
      }),
    );
    expect(statuses.filter((x) => x >= 500)).toEqual([]);
    expect(await healthy()).toBe(true);
  });

  it('delete a page whose file cannot be removed, and continue a sweep after such a file', async () => {
    const dir = join(s.root, 'snapshots');
    await mkdir(dir, { recursive: true });
    const locked = join(dir, 'a-locked');
    await mkdir(locked);
    await writeFile(join(locked, 'f'), 'x');
    await chmod(locked, 0o500);
    await writeFile(join(dir, 'b-stray'), 'x');
    try {
      await s.parts.snapshots.sweep().catch(() => undefined);
      expect(await readdir(dir)).not.toContain('b-stray');
    } finally {
      await chmod(locked, 0o700);
      await rm(locked, { recursive: true });
    }

    const id = await upload(s, 'anna', random(10));
    const files = join(s.root, 'snapshots-moved');
    await rm(files, { recursive: true, force: true });
    await rename(dir, files);
    await writeFile(dir, 'not a folder');
    try {
      expect((await s.call('anna', 'DELETE', `/snapshots/${id}`)).status).toBe(204);
      await s.parts.snapshots.sweep();
    } finally {
      await rm(dir);
      await rename(files, dir);
    }
    expect((await fetch(`${s.url}/s/${id}`)).status).toBe(410);
  });
});
