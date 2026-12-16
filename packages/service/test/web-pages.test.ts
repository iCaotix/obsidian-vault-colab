import { createHash } from 'node:crypto';
import { mkdtemp, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type AdminSnapshotInfo,
  LIMITS,
  type MeResponse,
  newSnapshotKey,
  openSnapshot,
  type SnapshotInfo,
  sealSnapshot,
} from '@vault-colab/shared';
import { describe, expect, it } from 'vitest';
import { Db } from '../src/db.ts';
import { Snapshots } from '../src/snapshots.ts';
import { UPLOAD_TTL_MS } from '../src/uploads.ts';
import { removeRoot, type Service, useService } from './service.ts';

// docs/design/web-pages.md.

const MIB = 1024 * 1024;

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
    });
    expect(r.status).toBe(413);
    expect(r.json.error).toBe('snapshot_too_large');
    const sizes = [];
    for (let i = 0; i < 10; i++)
      sizes.push((await s.call('bob', 'POST', '/snapshots', { size_bytes: 50 * MIB, expires_days: 1 })).status);
    expect(sizes).toEqual([201, 201, 201, 201, 201, 201, 201, 201, 201, 201]);
    const full = await s.call<{ error: string }>('bob', 'POST', '/snapshots', { size_bytes: 1, expires_days: 1 });
    expect(full.status).toBe(409);
    expect(full.json.error).toBe('snapshot_quota');
  });

  it('reject bad requests, and requests without a session', async () => {
    expect((await s.call(null, 'POST', '/snapshots', { size_bytes: 10, expires_days: 1 })).status).toBe(401);
    for (const body of [
      { size_bytes: 0, expires_days: 1 },
      { size_bytes: 10, expires_days: 0 },
      { size_bytes: 10 },
      { size_bytes: 1.5, expires_days: 1 },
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

    const all = await s.ok<AdminSnapshotInfo[]>('admin', 'GET', '/admin/snapshots');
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
    const r = await s.call<{ error: string }>('anna', 'POST', '/snapshots', { size_bytes: 1, expires_days: 1 });
    expect(r.status).toBe(403);
    expect(r.json.error).toBe('pages_off');
    expect((await s.ok<MeResponse>('anna', 'GET', '/me')).limits.snapshot_quota_bytes).toBe(0);
  });
});

describe('Snapshots', () => {
  it('deletes expired pages, unfinished pages and files without a page', async () => {
    const root = await mkdtemp(join(tmpdir(), 'vault-colab-pages-'));
    try {
      const db = new Db(join(root, 'db.sqlite'));
      const anna = db.run(
        "INSERT INTO users (username, password_hash, author_name, author_email, created_at) VALUES ('anna', '', 'Anna', 'a@x', '2026-01-01')",
      ).id;
      let t = Date.parse('2026-12-01T00:00:00Z');
      const pages = new Snapshots(db, join(root, 'snapshots'), () => t);
      const limits = { maxBytes: MIB, quotaBytes: 10 * MIB };
      const body = async function* () {
        yield new Uint8Array(10);
      };
      const day = pages.create(anna, 10, 1, limits);
      const never = pages.create(anna, 10, null, limits);
      const unfinished = pages.create(anna, 10, null, limits);
      expect(await pages.receive(day.id, anna, 0, body())).toBe(10);
      expect(await pages.receive(never.id, anna, 0, body())).toBe(10);
      await writeFile(join(root, 'snapshots', 'stray'), 'x');
      expect(day.expires_at).toBe('2026-12-02T00:00:00.000Z');
      expect(never.expires_at).toBeNull();

      t += UPLOAD_TTL_MS + 1000;
      await pages.sweep();
      expect(await pages.readable(day.id)).not.toBeNull();
      expect((await readdir(join(root, 'snapshots'))).sort()).toEqual([day.id, never.id].sort());
      expect(pages.of(anna).map((p) => p.id)).not.toContain(unfinished.id);

      t = Date.parse('2026-12-02T00:00:00Z');
      // Expired before the sweep: no longer readable.
      expect(await pages.readable(day.id)).toBeNull();
      expect(pages.of(anna).map((p) => p.id)).toEqual([never.id]);
      await pages.sweep();
      expect(await readdir(join(root, 'snapshots'))).toEqual([never.id]);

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
