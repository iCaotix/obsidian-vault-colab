import { randomBytes } from 'node:crypto';
import { gitBlobSha, LIMITS, type VaultInfo } from '@vault-colab/shared';
import { describe, expect, it } from 'vitest';
import { mountContexts } from '../src/sync/contexts.ts';
import { SyncEngine } from '../src/sync/engine.ts';
import type { SyncApi } from '../src/sync/types.ts';
import { MemoryFiles, MemoryState } from './memory.ts';

// A large download replaces a file in several steps, and Obsidian may close
// after any of them (sync/incoming.ts). Each test here lets a sync go one
// step further than the last time, ends it there as a crash does, and looks
// at what the next start makes of it. The service is a few lines in memory:
// against the real one, with git behind it, these take minutes.

const PIECE = 1000;
const STATE = '.obsidian/plugins/vault-colab/state/';
const random = (size: number) => new Uint8Array(randomBytes(size));

/** A service with one mount, and every change a device sent it. */
class Service implements SyncApi {
  readonly files = new Map<string, Uint8Array>();
  readonly blobs = new Map<string, Uint8Array>();
  readonly sent: string[] = [];

  async put(path: string, data: Uint8Array) {
    this.files.set(path, data);
    this.blobs.set(await gitBlobSha(data), data);
  }

  async tree() {
    const files = await Promise.all(
      [...this.files].map(async ([path, data]) => ({ path, sha: await gitBlobSha(data), size: data.byteLength })),
    );
    return { head: 'a'.repeat(40), files, unsaved: [], ignore: '' };
  }

  async blob(_mount: number, sha: string) {
    return this.blobs.get(sha)!;
  }

  async blobPart(_mount: number, sha: string, offset: number, length: number) {
    return this.blobs.get(sha)!.slice(offset, offset + length);
  }

  async upload(_mount: number, sha: string, content: Uint8Array) {
    this.blobs.set(sha, content);
  }

  async changes(_mount: number, { changes }: Parameters<SyncApi['changes']>[1]) {
    for (const c of changes) {
      this.sent.push(`${c.op} ${c.path}`);
      if (c.op === 'delete') this.files.delete(c.path);
      else if ('blob' in c && c.blob) this.files.set(c.path, this.blobs.get(c.blob)!);
      else if ('content' in c && c.content) await this.put(c.path, Buffer.from(c.content, 'base64'));
    }
    return { head: 'b'.repeat(40) };
  }
}

/** One device; a new engine for every sync, as after a start. */
class Phone {
  readonly files = new MemoryFiles();
  readonly state = new MemoryState();
  readonly service: Service;
  folder = 'Trip';

  constructor(service: Service) {
    this.service = service;
  }

  sync() {
    const vault: VaultInfo = {
      id: 1,
      name: 'V',
      mounts: [
        { id: 7, kind: 'share', name: this.folder, mode: 'rw', shared_by: 'eve', repo_id: null, state: 'active' },
      ],
    };
    const [m] = mountContexts(vault, {
      configDir: '.obsidian',
      pluginDir: '.obsidian/plugins/vault-colab',
      username: 'anna',
      renames: [],
      limits: { ...LIMITS, maxInlineBytes: 100, pieceBytes: PIECE },
    });
    return new SyncEngine(this.files, this.service, this.state, () => null).syncMount(m!);
  }

  get(path: string) {
    return this.files.files.get(`${this.folder}/${path}`)?.data;
  }

  /** Lets `steps` writes through, then ends every further one; false when the sync got to its end. */
  async stoppedAfter(steps: number): Promise<boolean> {
    let left = steps;
    const undo: (() => void)[] = [];
    const wrap = <T extends object>(on: T, names: (keyof T)[]) => {
      for (const name of names) {
        const own = on[name] as (...args: unknown[]) => Promise<unknown>;
        (on as Record<keyof T, unknown>)[name] = async (...args: unknown[]) => {
          if (left-- <= 0) throw new Error('Obsidian closed');
          return own.apply(on, args);
        };
        undo.push(() => delete on[name]);
      }
    };
    wrap(this.files, ['write', 'append', 'copy', 'remove', 'rename', 'removeFolder']);
    wrap(this.state, ['save', 'clear', 'writeBase']);
    const end = await this.sync().then(
      () => null,
      (e: Error) => e.message,
    );
    for (const u of undo) u();
    if (end !== null) expect(end).toBe('Obsidian closed');
    return left < 0;
  }

  /** What is left of downloads. */
  traces() {
    return this.files.paths().filter((p) => p.startsWith(STATE));
  }
}

/** Runs `attempt` with one more step each time, until a sync gets to its end; answers how many it took. */
async function everyStep(attempt: (steps: number) => Promise<boolean>): Promise<number> {
  for (let steps = 0; ; steps++) if (!(await attempt(steps))) return steps;
}

const same = (a: Uint8Array | undefined, b: Uint8Array) => a !== undefined && Buffer.from(a).equals(Buffer.from(b));

describe('a large download that Obsidian closes on', () => {
  const start = async (old: Uint8Array | null) => {
    const service = new Service();
    const phone = new Phone(service);
    await service.put('Note.md', new TextEncoder().encode('a note\n'));
    if (old) await service.put('film.mp4', old);
    await phone.sync();
    return { service, phone };
  };

  it.each([
    ['a new file', false],
    ['a new version', true],
  ])('%s is whole at the next start, and nothing is deleted for the others', async (_name, replaces) => {
    const steps = await everyStep(async (n) => {
      const { service, phone } = await start(replaces ? random(2500) : null);
      const film = random(3500);
      await service.put('film.mp4', film);
      const stopped = await phone.stoppedAfter(n);
      const r = await phone.sync();
      expect(same(phone.get('film.mp4'), film), `after ${n} steps`).toBe(true);
      expect(service.sent, `after ${n} steps`).toEqual([]);
      expect(r.conflicts, `after ${n} steps`).toEqual([]);
      expect(phone.traces(), `after ${n} steps`).toEqual([]);
      return stopped;
    });
    // Four pieces, the note, one or two moves, the state, the note again, the old file.
    expect(steps).toBeGreaterThanOrEqual(replaces ? 10 : 9);
  });

  it('a version that came meanwhile wins, without a conflict copy', async () => {
    await everyStep(async (n) => {
      const { service, phone } = await start(random(2500));
      await service.put('film.mp4', random(3500));
      const stopped = await phone.stoppedAfter(n);
      const newest = random(4500);
      await service.put('film.mp4', newest);
      const r = await phone.sync();
      expect(same(phone.get('film.mp4'), newest), `after ${n} steps`).toBe(true);
      expect(service.sent, `after ${n} steps`).toEqual([]);
      expect(r.conflicts, `after ${n} steps`).toEqual([]);
      expect(phone.traces(), `after ${n} steps`).toEqual([]);
      return stopped;
    });
  });

  it('a file changed on both sides keeps both versions', async () => {
    await everyStep(async (n) => {
      const { service, phone } = await start(random(2500));
      const [theirs, mine] = [random(3500), random(2800)];
      await service.put('film.mp4', theirs);
      await phone.files.write('Trip/film.mp4', mine);
      const stopped = await phone.stoppedAfter(n);
      await phone.sync();
      await phone.sync();
      expect(same(phone.get('film.mp4'), theirs), `after ${n} steps`).toBe(true);
      const copies = [...service.files].filter(([path]) => path.includes('(conflict'));
      expect(copies.length, `after ${n} steps`).toBeGreaterThanOrEqual(1);
      for (const [path, data] of copies) {
        expect(same(data, mine), `${path} after ${n} steps`).toBe(true);
        expect(same(phone.get(path), mine)).toBe(true);
      }
      expect(service.sent.filter((c) => !c.startsWith('create'))).toEqual([]);
      expect(phone.traces()).toEqual([]);
      return stopped;
    });
  });

  it('a file edited after the stop is an edit, not the download', async () => {
    await everyStep(async (n) => {
      const { service, phone } = await start(random(2500));
      await service.put('film.mp4', random(3500));
      const stopped = await phone.stoppedAfter(n);
      const edited = random(2900);
      await phone.files.write('Trip/film.mp4', edited);
      await phone.sync();
      await phone.sync();
      const kept = [...service.files.values()].some((data) => same(data, edited));
      expect(kept, `after ${n} steps`).toBe(true);
      return stopped;
    });
  });

  it('a folder renamed after the stop gets the file under its new name', async () => {
    await everyStep(async (n) => {
      const { service, phone } = await start(random(2500));
      const film = random(3500);
      await service.put('film.mp4', film);
      const stopped = await phone.stoppedAfter(n);
      await phone.files.rename('Trip', 'Journey');
      phone.folder = 'Journey';
      await phone.sync();
      expect(same(phone.get('film.mp4'), film), `after ${n} steps`).toBe(true);
      expect(phone.files.paths().filter((p) => p.startsWith('Trip/'))).toEqual([]);
      expect(service.sent, `after ${n} steps`).toEqual([]);
      return stopped;
    });
  });
});
