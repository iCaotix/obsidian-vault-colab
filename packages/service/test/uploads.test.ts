import { randomBytes } from 'node:crypto';
import { readdir, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  LIMITS,
  type OwnedShareInfo,
  type TreeResponse,
  type UploadResponse,
  type VaultInfo,
} from '@vault-colab/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import type { RepoManager } from '../src/repos.ts';
import type { RepoRow } from '../src/store/rows.ts';
import { UPLOAD_TTL_MS, Uploads } from '../src/uploads.ts';
import { b64, gitSha, sendPiece, useService } from './service.ts';

// Large files (design doc: Commit request). A device uploads them as raw bytes,
// and the service streams them to the disk and into the clone. A change then
// identifies them, and a read streams them back.

const MIB = 1024 * 1024;

describe('uploads', () => {
  const s = useService({ people: ['marcel', 'anna'], serve: {}, config: { maxFileBytes: 40 * MIB } });
  let root: number;
  let repoId: number;
  let annaTrip: number;
  let annaVault: VaultInfo;
  let shareId: number;

  const upload = async (who: string, mount: number, data: Uint8Array) => {
    for (let offset = 0; ; ) {
      const part = { sha: gitSha(data), size: data.length, offset };
      const res = await sendPiece(s, who, mount, part, data.slice(offset, offset + LIMITS.pieceBytes));
      const json = (await res.json()) as UploadResponse & { error: string; received: number };
      if (res.status !== 200) return { status: res.status, json };
      offset = json.received;
    }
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

  it('accepts a raw file, a change identifies it by its sha, and a read streams all of it back', async () => {
    const data = new Uint8Array(30 * MIB);
    for (let i = 0; i < data.length; i += 4096) data[i] = i % 251;
    const sent = await upload('marcel', root, data);
    expect(sent.status).toBe(201);
    expect(sent.json).toEqual({ sha: gitSha(data), size: data.length });
    // After the upload, only the blob in the clone stays.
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
    // The size of the file counts for the user who changed it, the same as for inline content.
    const unsaved = await s.ok<{ files: { path: string; changed_by: { bytes: number }[] }[] }>(
      'marcel',
      'GET',
      `/mounts/${root}/unsaved`,
    );
    expect(unsaved.files.find((f) => f.path === 'Media/video.mp4')?.changed_by[0]?.bytes).toBe(data.length);
  });

  it('uses an upload for an update and for a rename', async () => {
    const sent = await upload('marcel', root, new Uint8Array(3 * MIB).fill(7));
    expect(sent.status).toBe(201);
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

  it('accepts only a blob that the same user uploaded, never one from the clone or from a different user', async () => {
    // Anna knows the sha of a file outside her share. A change with this sha must not copy the file into Trip.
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

    // Her own upload into the share is accepted, and goes into the shared folder.
    const hers = await upload('anna', annaTrip, new Uint8Array(2 * MIB).fill(4));
    expect(hers.status).toBe(201);
    await s.ok('anna', 'POST', `/mounts/${annaTrip}/changes`, {
      changes: [{ op: 'create', path: 'photo.jpg', blob: hers.json.sha }],
    });
    expect(await s.sha('marcel', root, 'Trip/photo.jpg')).toBe(hers.json.sha);
  });

  it('rejects a change with the two fields content and blob, or with none, and an upload into a read-only share', async () => {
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
    const res = await sendPiece(s, who, mount, { sha, size, offset }, body);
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

  it('accepts a file in pieces, which a change then identifies, and reads it back in pieces', async () => {
    const data = random(10 * MIB + 17);
    const sha = gitSha(data);
    expect(await send('marcel', root, data, 0)).toEqual({ status: 200, received: PIECE });
    expect(await send('marcel', root, data, PIECE)).toEqual({ status: 200, received: 2 * PIECE });
    // The file is not complete. A change cannot use it.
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
    // After the end, no bytes, and more than one piece.
    for (const [offset, length] of [
      [data.length, 1],
      [0, 0],
      [0, PIECE + 1],
    ] as const) {
      expect((await read(offset, length)).status).toBe(400);
    }
  });

  it('gives the position for the next piece, after an interruption and after a lost answer', async () => {
    const data = random(9 * MIB);
    const sha = gitSha(data);
    await send('marcel', root, data, 0);
    // The answer was lost, thus the same piece comes again. A device can also start from the beginning.
    const lost = await send('marcel', root, data, 0);
    expect([lost.status, lost.error, lost.received]).toEqual([409, 'upload_offset', PIECE]);
    const ahead = await send('marcel', root, data, 2 * PIECE);
    expect([ahead.status, ahead.received]).toEqual([409, PIECE]);

    // The service removes the data of a piece that stops before its end.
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
    // The last answer was lost. The service gives it again.
    expect(await send('marcel', root, data, 2 * PIECE)).toEqual({ status: 201, sha, size: data.length });
  });

  it('deletes a file with an incorrect sha, for example one that changed during the upload', async () => {
    const data = random(5 * MIB);
    const other = gitSha(random(10));
    await send('marcel', root, data, 0, other);
    const last = await send('marcel', root, data, PIECE, other);
    expect([last.status, last.error]).toEqual([409, 'upload_mismatch']);
    expect(await waiting()).toEqual([]);
    expect((await create('marcel', root, 'wrong.bin', other)).json.error).toBe('upload_missing');
  });

  it('rejects a file above the maximum size, a piece that is too long or empty, and a sha that is not valid', async () => {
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

  it('separates the uploads of each user, and never tells that the clone already has a blob', async () => {
    const data = random(6 * MIB);
    const sha = gitSha(data);
    await send('marcel', root, data, 0);
    await send('marcel', root, data, PIECE);
    expect((await create('marcel', root, 'Private/film.mp4', sha)).status).toBe(200);
    // Anna knows the sha. She must send the file, as if it were new.
    expect(await send('anna', trip, data, 0)).toEqual({ status: 200, received: PIECE });
    expect((await create('anna', trip, 'stolen.mp4', sha)).json.error).toBe('upload_missing');
    expect((await send('anna', trip, data, PIECE)).status).toBe(201);
    expect((await create('anna', trip, 'own.mp4', sha)).status).toBe(200);
  });

  it('accepts the same file from two devices of a user at the same time', async () => {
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
  it('deletes an upload that no device continued for one hour, and starts again', async () => {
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

  it('deletes an upload after one hour, and keeps uploads separately for each user and repo', async () => {
    let t = 0;
    const sha = 'a'.repeat(40);
    const repos = { storeFile: async () => sha } as unknown as RepoManager;
    const dir = join(tmpdir(), `vault-colab-uploads-${process.pid}`);
    const uploads = new Uploads(dir, repos, () => t);
    const body = new Blob([new Uint8Array(10)]).stream();
    await uploads.receivePiece({ id: 1 } as RepoRow, 7, { sha, size: 10, offset: 0, body }, 100);
    expect(uploads.uploaded(7, 1, 'a'.repeat(40))).toEqual({ sha: 'a'.repeat(40), size: 10 });
    expect(uploads.uploaded(8, 1, 'a'.repeat(40))).toBeUndefined();
    expect(uploads.uploaded(7, 2, 'a'.repeat(40))).toBeUndefined();
    t = UPLOAD_TTL_MS + 1;
    expect(uploads.uploaded(7, 1, 'a'.repeat(40))).toBeUndefined();
    await uploads.clear();
  });
});
