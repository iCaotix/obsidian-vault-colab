import { createHash, randomBytes } from 'node:crypto';
import { readdir, stat } from 'node:fs/promises';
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

describe('uploads in pieces', () => {
  const PIECE = 4 * MIB;
  const s = useService({ people: ['marcel', 'anna'], serve: {}, config: { maxFileBytes: 12 * MIB } });
  let root: number;
  let trip: number;

  const random = (size: number) => new Uint8Array(randomBytes(size));

  const piece = async (
    who: string,
    mount: number,
    sha: string,
    size: number,
    offset: number,
    body: BodyInit | null,
  ) => {
    const res = await fetch(`${s.url}/mounts/${mount}/blobs/${sha}?size=${size}&offset=${offset}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${s.tokens[who]}`, 'content-type': 'application/octet-stream' },
      body,
      duplex: 'half',
    } as RequestInit);
    const json = (await res.json()) as { error?: string; received?: number; sha?: string; size?: number };
    return { status: res.status, ...json };
  };
  const send = (who: string, mount: number, data: Uint8Array, offset: number, sha = gitSha(data)) =>
    piece(who, mount, sha, data.length, offset, data.slice(offset, offset + PIECE));
  const waiting = () => readdir(join(s.root, 'uploads')).catch(() => []);
  const create = (who: string, mount: number, path: string, blob: string) =>
    s.call<{ error: string }>(who, 'POST', `/mounts/${mount}/changes`, { changes: [{ op: 'create', path, blob }] });

  beforeAll(async () => {
    const v = await s.vaultWithRepo('marcel', 'Personal');
    root = v.mount;
    await s.ok('marcel', 'POST', `/mounts/${root}/changes`, {
      changes: [{ op: 'create', path: 'Trip/Plan.md', content: b64('plan\n') }],
    });
    const share = await s.ok<OwnedShareInfo>('marcel', 'POST', '/shares', {
      repo_id: v.repo.id,
      path: 'Trip',
      recipient: 'anna',
      mode: 'rw',
    });
    const vault = await s.ok<VaultInfo>('anna', 'POST', '/vaults', { name: 'Anna' });
    trip = (
      await s.ok<{ id: number }>('anna', 'POST', `/shares/${share.id}/mounts`, { vault_id: vault.id, name: 'Trip' })
    ).id;
  });

  it('takes a file in pieces, which a change then names, and reads it back in pieces', async () => {
    const data = random(10 * MIB + 17);
    const sha = gitSha(data);
    expect(await send('marcel', root, data, 0)).toEqual({ status: 200, received: PIECE });
    expect(await send('marcel', root, data, PIECE)).toEqual({ status: 200, received: 2 * PIECE });
    // Not whole yet: nothing can name it.
    expect((await create('marcel', root, 'talk.mp4', sha)).json.error).toBe('upload_missing');
    expect(await send('marcel', root, data, 2 * PIECE)).toEqual({ status: 201, sha, size: data.length });
    expect(await waiting()).toEqual([]);
    expect((await create('marcel', root, 'talk.mp4', sha)).status).toBe(200);

    const read = async (offset: number, length: number) => {
      const res = await fetch(`${s.url}/mounts/${root}/blob/${sha}?offset=${offset}&length=${length}`, {
        headers: { authorization: `Bearer ${s.tokens.marcel}` },
      });
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (res.ok) expect(res.headers.get('content-length')).toBe(String(bytes.length));
      return { status: res.status, bytes };
    };
    for (const [offset, length] of [
      [0, PIECE],
      [PIECE, PIECE],
      [2 * PIECE, PIECE],
      [5, 1],
      [data.length - 1, 100],
    ] as const) {
      const got = await read(offset, length);
      expect(got.status).toBe(200);
      expect(Buffer.from(got.bytes).equals(Buffer.from(data.subarray(offset, offset + length)))).toBe(true);
    }
    // Past the end, nothing at all, more than a piece.
    for (const [offset, length] of [
      [data.length, 1],
      [0, 0],
      [0, PIECE + 1],
    ] as const) {
      expect((await read(offset, length)).status).toBe(400);
    }
  });

  it('says where to go on: after a break, and after an answer that got lost', async () => {
    const data = random(9 * MIB);
    const sha = gitSha(data);
    await send('marcel', root, data, 0);
    // The answer got lost, so the same piece comes again; and a device that starts over.
    const lost = await send('marcel', root, data, 0);
    expect([lost.status, lost.error, lost.received]).toEqual([409, 'upload_offset', PIECE]);
    const ahead = await send('marcel', root, data, 2 * PIECE);
    expect([ahead.status, ahead.received]).toEqual([409, PIECE]);

    // A piece that breaks off halfway leaves nothing behind.
    const broken = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(data.slice(PIECE, PIECE + MIB));
      },
      async pull(controller) {
        await new Promise((r) => setTimeout(r, 50));
        controller.error(new Error('the phone went away'));
      },
    });
    await expect(piece('marcel', root, sha, data.length, PIECE, broken)).rejects.toThrow();
    await expect
      .poll(async () => {
        const [file] = await waiting();
        return (await stat(join(s.root, 'uploads', file!))).size;
      })
      .toBe(PIECE);

    await send('marcel', root, data, PIECE);
    expect((await send('marcel', root, data, 2 * PIECE)).status).toBe(201);
    // The last answer got lost: it is said again.
    expect(await send('marcel', root, data, 2 * PIECE)).toEqual({ status: 201, sha, size: data.length });
  });

  it('drops a file that arrives with another sha, as one that changed while it was sent', async () => {
    const data = random(5 * MIB);
    const other = gitSha(random(10));
    await send('marcel', root, data, 0, other);
    const last = await send('marcel', root, data, PIECE, other);
    expect([last.status, last.error]).toEqual([409, 'upload_mismatch']);
    expect(await waiting()).toEqual([]);
    expect((await create('marcel', root, 'wrong.bin', other)).json.error).toBe('upload_missing');
  });

  it('refuses a file above the maximum, a piece that is too long or empty, and a sha that is none', async () => {
    const sha = gitSha(random(3));
    const tooLarge = await piece('marcel', root, sha, 12 * MIB + 1, 0, random(10));
    expect([tooLarge.status, tooLarge.error]).toEqual([413, 'file_too_large']);
    const long = await piece('marcel', root, sha, 12 * MIB, 0, random(PIECE + 1));
    expect([long.status, long.error]).toEqual([413, 'piece_too_large']);
    const past = await piece('marcel', root, sha, 100, 0, random(101));
    expect([past.status, past.error]).toEqual([413, 'piece_too_large']);
    expect((await piece('marcel', root, sha, 100, 0, null)).status).toBe(400);
    expect((await piece('marcel', root, 'nonsense', 100, 0, random(100))).status).toBe(400);
    expect((await piece('marcel', root, sha, 100, -1, random(100))).status).toBe(400);
    expect(await waiting()).toEqual([]);
  });

  it("keeps each user's upload apart, and never says the clone has a blob already", async () => {
    const data = random(6 * MIB);
    const sha = gitSha(data);
    await send('marcel', root, data, 0);
    await send('marcel', root, data, PIECE);
    expect((await create('marcel', root, 'Private/film.mp4', sha)).status).toBe(200);
    // Anna knows the sha. She has to send the file like one nobody has.
    expect(await send('anna', trip, data, 0)).toEqual({ status: 200, received: PIECE });
    expect((await create('anna', trip, 'stolen.mp4', sha)).json.error).toBe('upload_missing');
    expect((await send('anna', trip, data, PIECE)).status).toBe(201);
    expect((await create('anna', trip, 'own.mp4', sha)).status).toBe(200);
  });

  it('takes the same file from two devices of a user at once', async () => {
    const data = random(7 * MIB);
    const device = async () => {
      for (let offset = 0; ; ) {
        const a = await send('marcel', root, data, offset);
        if (a.status === 201) return a.sha;
        expect([200, 409]).toContain(a.status);
        offset = a.received!;
      }
    };
    expect(await Promise.all([device(), device()])).toEqual([gitSha(data), gitSha(data)]);
    expect(await waiting()).toEqual([]);
  });
});

describe('Uploads', () => {
  it('drops an upload nobody went on with for an hour, and starts over', async () => {
    let t = 0;
    const sha = 'b'.repeat(40);
    const repos = { storeFile: async () => sha } as unknown as RepoManager;
    const dir = join(tmpdir(), `vault-colab-pieces-${process.pid}`);
    const uploads = new Uploads(dir, repos, () => t);
    const row = { id: 1 } as RepoRow;
    const put = (offset: number, bytes: number) =>
      uploads.receivePiece(row, 7, { sha, size: 10, offset, body: new Blob([new Uint8Array(bytes)]).stream() }, 100);
    expect(await put(0, 4)).toEqual({ received: 4 });
    t = UPLOAD_TTL_MS;
    await uploads.sweep();
    expect(await put(4, 2)).toEqual({ received: 6 });
    t = 2 * UPLOAD_TTL_MS + 1;
    await uploads.sweep();
    expect(await readdir(dir)).toEqual([]);
    await expect(put(6, 4)).rejects.toMatchObject({ code: 'upload_offset', extra: { received: 0 } });
    expect(await put(0, 10)).toEqual({ sha, size: 10 });
    await uploads.clear();
  });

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
