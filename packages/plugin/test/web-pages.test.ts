import { LIMITS, newSnapshotKey, openSnapshot, sealSnapshot } from '@vault-collab/shared';
import { describe, expect, it } from 'vitest';
import { startService } from '../../service/test/service.ts';
import { ApiClient, type HttpResponse, type Transport } from '../src/api.ts';
import { ApiError } from '../src/api-error.ts';

// docs/design/web-pages.md: the plugin's side of the upload.

const json = (status: number, body: unknown): HttpResponse => ({
  status,
  bytes: new TextEncoder().encode(JSON.stringify(body)),
});

describe('uploadSnapshot', () => {
  it('sends a page in pieces to the service, which gives it to a person without an account', async () => {
    const s = await startService({ people: ['anna'] });
    try {
      const transport: Transport = async (req) => {
        const init: RequestInit = { method: req.method, headers: req.headers };
        if (req.body !== undefined) init.body = req.body;
        const res = await s.app.request(req.url, init);
        return { status: res.status, bytes: new Uint8Array(await res.arrayBuffer()) };
      };
      const client = new ApiClient('http://vault-collab.test', s.tokens.anna!, transport);
      // Text that does not compress: more than one piece after the encryption.
      const random = new Uint8Array(5 * 1024 * 1024);
      for (let i = 0; i < random.length; i += 65_536) crypto.getRandomValues(random.subarray(i, i + 65_536));
      const noise = Array.from(random, (b) => b.toString(16)).join('');
      const html = `<!DOCTYPE html><html><head><title>Trip</title></head><body>${noise}</body></html>`;
      const key = newSnapshotKey();
      const sealed = await sealSnapshot(html, key);
      expect(sealed.byteLength).toBeGreaterThan(LIMITS.pieceBytes);
      const share = { key, title: 'Trip', path: 'Trip.md', vault_id: null };
      const sent: number[] = [];
      const page = await client.uploadSnapshot(sealed, 30, share, (n) => sent.push(n));
      expect(sent).toEqual([0, LIMITS.pieceBytes, sealed.byteLength]);
      expect(Date.parse(page.expires_at!) - Date.parse(page.created_at)).toBe(30 * 86_400_000);

      const me = await client.me();
      expect(me.snapshots?.map((p) => p.id)).toEqual([page.id]);
      const data = await s.app.request(`/s/${page.id}/data`);
      expect(await openSnapshot(new Uint8Array(await data.arrayBuffer()), key)).toBe(html);

      // A different device of the user gets all that it needs for the link and an update.
      const phone = new ApiClient(
        'http://vault-collab.test',
        await s.session('anna', 'anna-password', 'phone'),
        transport,
      );
      expect((await phone.me()).snapshots[0]?.share).toEqual(share);
      await phone.setSnapshotShare(page.id, { ...share, path: 'Italy.md' });
      expect((await client.me()).snapshots[0]?.share?.path).toBe('Italy.md');

      // An update that is smaller, behind the same link and with the same key.
      await phone.updateSnapshot(page.id, await sealSnapshot('<p>new</p>', key), (n) => sent.push(n));
      const updated = await s.app.request(`/s/${page.id}/data`);
      expect(await openSnapshot(new Uint8Array(await updated.arrayBuffer()), key)).toBe('<p>new</p>');
      expect((await client.me()).snapshots.map((p) => [p.id, p.expires_at])).toEqual([[page.id, page.expires_at]]);

      await client.deleteSnapshot(page.id);
      expect((await s.app.request(`/s/${page.id}/data`)).status).toBe(410);
      await expect(client.deleteSnapshot(page.id)).rejects.toThrow(ApiError);
    } finally {
      await s.close();
    }
  });

  it('sends a piece again after a lost answer, at the position that the service gives', async () => {
    const offsets: number[] = [];
    let drop = 1;
    const client = new ApiClient(
      'http://x',
      't',
      async (req) => {
        if (req.url.endsWith('/snapshots')) {
          return json(201, { id: 'p', size_bytes: 10, created_at: '2026-12-01T00:00:00Z', expires_at: null });
        }
        const offset = Number(new URL(req.url).searchParams.get('offset'));
        offsets.push(offset);
        // The service got the first piece, but the answer was lost.
        if (drop-- > 0) throw new Error('network changed');
        if (offset === 0) return json(409, { error: 'upload_offset', received: 10 });
        return json(200, { received: 10 });
      },
      async () => {},
    );
    await client.uploadSnapshot(new Uint8Array(10), null, { key: 'k', title: 'T', path: null, vault_id: null });
    expect(offsets).toEqual([0, 0]);
  });
});
