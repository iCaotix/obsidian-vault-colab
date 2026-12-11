import { createHash } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OwnedShareInfo, TreeResponse, UploadResponse, VaultInfo } from '@vault-colab/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import type { RepoManager } from '../src/repos.ts';
import type { RepoRow } from '../src/store/rows.ts';
import { UPLOAD_TTL_MS, Uploads } from '../src/uploads.ts';
import { b64, useService } from './service.ts';

// Large files (design doc: Commit request): uploaded raw, streamed to disk
// and into the clone, then named by a change; and read back as a stream.

const MIB = 1024 * 1024;
const gitSha = (data: Uint8Array) => createHash('sha1').update(`blob ${data.byteLength}\0`).update(data).digest('hex');

/** A body of `size` bytes sent in 64 KiB chunks with no Content-Length, counting what was read of it. */
function chunked(size: number, fill: number) {
  const counter = { sent: 0 };
  const chunk = new Uint8Array(64 * 1024).fill(fill);
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (counter.sent >= size) return controller.close();
      const part = chunk.subarray(0, Math.min(chunk.length, size - counter.sent));
      counter.sent += part.length;
      controller.enqueue(part);
    },
  });
  return { stream, counter };
}

describe('uploads', () => {
  const s = useService({ people: ['marcel', 'anna'], serve: {}, config: { maxFileBytes: 40 * MIB } });
  let root: number;
  let repoId: number;
  let annaTrip: number;
  let annaVault: VaultInfo;
  let shareId: number;

  const upload = async (who: string, mount: number, body: BodyInit, headers: Record<string, string> = {}) => {
    const res = await fetch(`${s.url}/mounts/${mount}/blobs`, {
      method: 'POST',
      headers: { authorization: `Bearer ${s.tokens[who]}`, 'content-type': 'application/octet-stream', ...headers },
      body,
      duplex: 'half',
    } as RequestInit);
    return { status: res.status, json: (await res.json()) as UploadResponse & { error: string } };
  };

  beforeAll(async () => {
    const v = await s.vaultWithRepo('marcel', 'Personal');
    root = v.mount;
    repoId = v.repo.id;
    await s.ok('marcel', 'POST', `/mounts/${root}/changes`, {
      changes: [
        { op: 'create', path: 'Trip/Plan.md', content: b64('plan\n') },
        { op: 'create', path: 'Private/secret.pdf', content: b64('only marcel\n') },
      ],
    });
    const share = await s.ok<OwnedShareInfo>('marcel', 'POST', '/shares', {
      repo_id: repoId,
      path: 'Trip',
      recipient: 'anna',
      mode: 'rw',
    });
    shareId = share.id;
    annaVault = await s.ok<VaultInfo>('anna', 'POST', '/vaults', { name: 'Anna' });
    annaTrip = (
      await s.ok<{ id: number }>('anna', 'POST', `/shares/${shareId}/mounts`, { vault_id: annaVault.id, name: 'Trip' })
    ).id;
  });

  it('takes a file raw, a change names it by its sha, and a read streams it back whole', async () => {
    const data = new Uint8Array(30 * MIB);
    for (let i = 0; i < data.length; i += 4096) data[i] = i % 251;
    const sent = await upload('marcel', root, data);
    expect(sent.status).toBe(201);
    expect(sent.json).toEqual({ sha: gitSha(data), size: data.length });
    // Nothing is left of the upload but the blob in the clone.
    expect(await readdir(join(s.root, 'uploads'))).toEqual([]);

    await s.ok('marcel', 'POST', `/mounts/${root}/changes`, {
      changes: [{ op: 'create', path: 'Media/video.mp4', blob: sent.json.sha }],
    });
    const tree = await s.ok<TreeResponse>('marcel', 'GET', `/mounts/${root}/tree`);
    expect(tree.files.find((f) => f.path === 'Media/video.mp4')).toEqual({
      path: 'Media/video.mp4',
      sha: sent.json.sha,
      size: data.length,
    });
    const res = await fetch(`${s.url}/mounts/${root}/blob/${sent.json.sha}`, {
      headers: { authorization: `Bearer ${s.tokens.marcel}` },
    });
    expect(res.headers.get('content-length')).toBe(String(data.length));
    expect(Buffer.from(await res.arrayBuffer()).equals(Buffer.from(data))).toBe(true);
    // The person who changed it counts by the file's size, as for content sent inline.
    const unsaved = await s.ok<{ files: { path: string; changed_by: { bytes: number }[] }[] }>(
      'marcel',
      'GET',
      `/mounts/${root}/unsaved`,
    );
    expect(unsaved.files.find((f) => f.path === 'Media/video.mp4')?.changed_by[0]?.bytes).toBe(data.length);
  });

  it('takes a body of unknown length too, and an upload into an update and a rename', async () => {
    const { stream } = chunked(3 * MIB, 7);
    const sent = await upload('marcel', root, stream);
    expect(sent.status).toBe(201);
    expect(sent.json.size).toBe(3 * MIB);
    const old = await s.sha('marcel', root, 'Media/video.mp4');
    await s.ok('marcel', 'POST', `/mounts/${root}/changes`, {
      changes: [{ op: 'update', path: 'Media/video.mp4', sha: old, blob: sent.json.sha }],
    });
    expect(await s.sha('marcel', root, 'Media/video.mp4')).toBe(sent.json.sha);

    const again = await upload('marcel', root, new Uint8Array(2 * MIB).fill(9));
    await s.ok('marcel', 'POST', `/mounts/${root}/changes`, {
      changes: [
        {
          op: 'rename',
          from_path: 'Media/video.mp4',
          path: 'Media/clip.mp4',
          sha: sent.json.sha,
          blob: again.json.sha,
        },
      ],
    });
    expect(await s.sha('marcel', root, 'Media/clip.mp4')).toBe(again.json.sha);
  });

  it('refuses a file over the maximum at once by its length, and partway when the length is not given', async () => {
    const declared = await upload('marcel', root, new Uint8Array(41 * MIB));
    expect([declared.status, declared.json.error]).toEqual([413, 'file_too_large']);

    const { stream, counter } = chunked(200 * MIB, 1);
    const streamed = await upload('marcel', root, stream);
    expect([streamed.status, streamed.json.error]).toEqual([413, 'file_too_large']);
    expect(counter.sent).toBeLessThan(60 * MIB);
    expect(await readdir(join(s.root, 'uploads'))).toEqual([]);
  });

  it("names only a blob its user uploaded: never one already in the clone, nor someone else's upload", async () => {
    // Anna knows the sha of a file outside her share: naming it must not copy the file into Trip.
    const secret = await s.sha('marcel', root, 'Private/secret.pdf');
    const copied = await s.call<{ error: string; paths: string[] }>('anna', 'POST', `/mounts/${annaTrip}/changes`, {
      changes: [{ op: 'create', path: 'stolen.pdf', blob: secret }],
    });
    expect([copied.status, copied.json.error, copied.json.paths]).toEqual([409, 'upload_missing', ['stolen.pdf']]);

    const marcels = await upload('marcel', root, new Uint8Array(2 * MIB).fill(3));
    const named = await s.call<{ error: string }>('anna', 'POST', `/mounts/${annaTrip}/changes`, {
      changes: [{ op: 'create', path: 'his.bin', blob: marcels.json.sha }],
    });
    expect([named.status, named.json.error]).toEqual([409, 'upload_missing']);

    // Her own upload into the share works, and lands in the shared folder.
    const hers = await upload('anna', annaTrip, new Uint8Array(2 * MIB).fill(4));
    expect(hers.status).toBe(201);
    await s.ok('anna', 'POST', `/mounts/${annaTrip}/changes`, {
      changes: [{ op: 'create', path: 'photo.jpg', blob: hers.json.sha }],
    });
    expect(await s.sha('marcel', root, 'Trip/photo.jpg')).toBe(hers.json.sha);
  });

  it('refuses a change with both content and blob, or neither, and an upload into a read-only share', async () => {
    const sent = await upload('marcel', root, new Uint8Array(2 * MIB).fill(5));
    for (const change of [
      { op: 'create', path: 'Both.bin', content: b64('x'), blob: sent.json.sha },
      { op: 'create', path: 'Neither.bin' },
    ]) {
      expect((await s.call('marcel', 'POST', `/mounts/${root}/changes`, { changes: [change] })).status).toBe(400);
    }
    await s.ok('marcel', 'PATCH', `/shares/${shareId}`, { mode: 'ro' });
    expect((await upload('anna', annaTrip, new Uint8Array(10))).status).toBe(403);
    await s.ok('marcel', 'PATCH', `/shares/${shareId}`, { mode: 'rw' });
  });
});

describe('Uploads', () => {
  it('forgets an upload after an hour, and keeps it per user and repo', async () => {
    let t = 0;
    const repos = { storeFile: async () => 'a'.repeat(40) } as unknown as RepoManager;
    const dir = join(tmpdir(), `vault-colab-uploads-${process.pid}`);
    const uploads = new Uploads(dir, repos, () => t);
    const body = new Blob([new Uint8Array(10)]).stream();
    await uploads.receive({ id: 1 } as RepoRow, 7, body, undefined, 100);
    expect(uploads.uploaded(7, 1, 'a'.repeat(40))).toEqual({ sha: 'a'.repeat(40), size: 10 });
    expect(uploads.uploaded(8, 1, 'a'.repeat(40))).toBeUndefined();
    expect(uploads.uploaded(7, 2, 'a'.repeat(40))).toBeUndefined();
    t = UPLOAD_TTL_MS + 1;
    expect(uploads.uploaded(7, 1, 'a'.repeat(40))).toBeUndefined();
    await uploads.clear();
  });
});
