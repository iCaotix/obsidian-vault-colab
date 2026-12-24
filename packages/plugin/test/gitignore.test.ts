import type { ChangeOp } from '@vault-collab/shared';
import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { type Service, useService } from '../../service/test/service.ts';
import { ApiClient, type Transport } from '../src/api.ts';
import { mountContexts } from '../src/sync/contexts.ts';
import { SyncEngine } from '../src/sync/engine.ts';
import { MemoryFiles, MemoryState } from './memory.ts';

// The sync with .gitignore files (docs/design/gitignore.md), against the real service.

class Device {
  readonly files = new MemoryFiles();
  readonly reads: string[] = [];
  readonly asked: string[][] = [];
  readonly changes: ChangeOp[] = [];
  private readonly api: ApiClient;
  private readonly engine: SyncEngine;
  private readonly vaultId: number;

  constructor(s: Service, who: string, vaultId: number) {
    const transport: Transport = async (req) => {
      const init: RequestInit = { method: req.method, headers: req.headers };
      if (req.body !== undefined) init.body = req.body;
      if (req.url.endsWith('/ignored')) this.asked.push(JSON.parse(req.body as string).paths);
      if (req.url.endsWith('/changes')) this.changes.push(...JSON.parse(req.body as string).changes);
      const res = await s.app.request(req.url, init);
      return { status: res.status, bytes: new Uint8Array(await res.arrayBuffer()) };
    };
    this.api = new ApiClient('http://vault-collab.test', s.tokens[who]!, transport);
    this.vaultId = vaultId;
    const read = this.files.read.bind(this.files);
    this.files.read = (path) => {
      this.reads.push(path);
      return read(path);
    };
    this.engine = new SyncEngine(this.files, this.api, new MemoryState(), parseYaml);
  }

  put(files: Record<string, string>): this {
    for (const [path, text] of Object.entries(files)) this.files.set(path, text);
    return this;
  }

  async sync(renames: [string, string][] = []) {
    this.reads.length = this.asked.length = this.changes.length = 0;
    const vault = (await this.api.me()).vaults.find((v) => v.id === this.vaultId)!;
    const results = [];
    for (const ctx of mountContexts(vault, {
      configDir: '.obsidian',
      pluginDir: '.obsidian/plugins/vault-collab',
      username: 'marcel',
      renames,
    })) {
      results.push(await this.engine.syncMount(ctx));
    }
    return results[0]!;
  }
}

describe('a vault with a .gitignore', () => {
  const s = useService({ people: ['marcel', 'anna'] });
  const vault = async (name: string) => {
    const v = await s.vaultWithRepo('marcel', name);
    const device = () => new Device(s, 'marcel', v.vault.id);
    const repo = async () =>
      (await s.ok<{ files: { path: string }[] }>('marcel', 'GET', `/mounts/${v.mount}/tree`)).files
        .map((f) => f.path)
        .sort();
    return { ...v, repoId: v.repo.id, a: device(), b: device(), repo };
  };

  it('never uploads an ignored file, also in the first sync with an empty repo', async () => {
    const { a, b, repo } = await vault('First');
    a.put({
      '.gitignore': '.obsidian/plugins/*/data.json\nnode_modules/\n*.key\n!public.key\n',
      'node_modules/x/.gitignore': 'y\n',
      'node_modules/x/y.js': 'code',
      'Sub/.gitignore': 'draft*\n',
      'Sub/draft.md': 'd\n',
      'Sub/ok.md': 'ok\n',
      '.obsidian/plugins/ai/data.json': '{"key":"secret"}',
      '.obsidian/plugins/ai/main.js': 'code',
      'my.key': 'secret',
      'public.key': 'public',
    });
    await a.sync();
    const synced = ['.gitignore', '.obsidian/plugins/ai/main.js', 'Sub/.gitignore', 'Sub/ok.md', 'public.key'];
    expect(await repo()).toEqual(synced);
    expect(a.changes.map((c) => c.path).sort()).toEqual(synced);
    // The device does not read them, and it asks for each file only one time.
    expect(a.reads.filter((p) => /data\.json|my\.key|draft/.test(p))).toEqual([]);
    expect(await a.sync()).toMatchObject({ pushed: 0, pulled: 0, deletedLocally: 0 });
    expect([a.asked, a.changes]).toEqual([[], []]);
    expect(a.files.text('my.key')).toBe('secret');

    // A second device has its own ignored files. They stay there.
    b.put({ 'my.key': 'other secret', 'x.key': 'x' });
    await b.sync();
    expect(b.files.text('my.key')).toBe('other secret');
    expect(b.files.paths()).toEqual([...synced, 'my.key', 'x.key'].sort());
    expect(await repo()).toEqual(synced);
  });

  it('applies a later change of the .gitignore, but not to files that the repo has', async () => {
    const { a, b, repo } = await vault('Later');
    a.put({ '.gitignore': '*.log\n', 'a.log': '1', 'has.txt': 'x\n' });
    await a.sync();
    await b.sync();
    // In one sync, a new rule and a new file for it.
    a.put({ '.gitignore': '*.log\n*.txt\n', 'new.txt': 'secret', 'has.txt': 'changed\n' });
    await a.sync();
    expect(await repo()).toEqual(['.gitignore', 'has.txt']);
    b.put({ 'other.txt': 'secret' });
    await b.sync();
    expect(b.files.text('has.txt')).toBe('changed\n');
    expect(await repo()).toEqual(['.gitignore', 'has.txt']);
    // Without the rule, the files go out.
    a.put({ '.gitignore': '*.log\n' });
    await a.sync();
    expect(await repo()).toEqual(['.gitignore', 'has.txt', 'new.txt']);
    a.files.files.delete('.gitignore');
    await a.sync();
    expect(await repo()).toEqual(['a.log', 'has.txt', 'new.txt']);
  });

  it('handles a deleted or moved file as Git handles a file that it no longer tracks', async () => {
    const { a, b, repo } = await vault('Untracked');
    a.put({ 'one.tmp': '1\n', 'two.tmp': '2\n', 'note.md': 'n\n', 'stays.md': 's\n' });
    await a.sync();
    await b.sync();
    a.put({ '.gitignore': '*.tmp\nPrivate/\n' });
    await a.sync();
    expect(await repo()).toContain('one.tmp');
    // B deletes the two files. A changed one of them, and keeps it only here.
    await b.sync();
    b.files.files.delete('one.tmp');
    b.files.files.delete('two.tmp');
    await b.sync();
    a.put({ 'two.tmp': 'edited\n' });
    await a.sync();
    expect([a.files.text('one.tmp'), a.files.text('two.tmp')]).toEqual([undefined, 'edited\n']);
    expect(await a.sync()).toMatchObject({ pushed: 0, deletedLocally: 0 });
    expect(a.files.text('two.tmp')).toBe('edited\n');
    // A note that moves into an ignored folder is only on this device.
    await a.files.rename('note.md', 'Private/note.md');
    await a.sync([['note.md', 'Private/note.md']]);
    await b.sync();
    expect(await repo()).toEqual(['.gitignore', 'stays.md']);
    expect(b.files.paths()).toEqual(['.gitignore', 'stays.md']);
    expect(a.files.text('Private/note.md')).toBe('n\n');
  });

  it('merges the rules of two devices', async () => {
    const { a, b } = await vault('Merged');
    a.put({ '.gitignore': '1\n2\n3\n4\n5\n', 'a.md': 'a\n' });
    await a.sync();
    await b.sync();
    a.put({ '.gitignore': 'top\n1\n2\n3\n4\n5\n', top: 'secret' });
    b.put({ '.gitignore': '1\n2\n3\n4\n5\nend\n', end: 'secret', 'b.md': 'b\n' });
    await a.sync();
    const r = await b.sync();
    await a.sync();
    expect(r.conflicts).toEqual([]);
    expect(a.files.text('.gitignore')).toBe('top\n1\n2\n3\n4\n5\nend\n');
    expect(a.files.paths()).toEqual(['.gitignore', 'a.md', 'b.md', 'top']);
  });

  it('applies to the files of a recipient, who sees only the shared folder', async () => {
    const { a, repo, repoId } = await vault('Shared');
    a.put({ '.gitignore': 'Projects/Trip/secret*\n', 'Projects/Trip/Plan.md': 'p\n' });
    await a.sync();
    const share = await s.ok<{ id: number }>('marcel', 'POST', '/shares', {
      repo_id: repoId,
      path: 'Projects/Trip',
      recipient: 'anna',
      mode: 'rw',
    });
    const own = await s.ok<{ id: number }>('anna', 'POST', '/vaults', { name: 'Anna' });
    await s.ok('anna', 'POST', `/shares/${share.id}/mounts`, { vault_id: own.id, name: 'Trip' });
    const anna = new Device(s, 'anna', own.id).put({ 'Trip/secret.md': 'x\n', 'Trip/ok.md': 'ok\n' });
    await anna.sync();
    expect(await repo()).toEqual(['.gitignore', 'Projects/Trip/Plan.md', 'Projects/Trip/ok.md']);
    expect(anna.files.paths()).toEqual(['Trip/Plan.md', 'Trip/ok.md', 'Trip/secret.md']);
  });
});
