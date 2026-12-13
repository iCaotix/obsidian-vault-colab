import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';

const run = promisify(execFile);

// The service uses node:sqlite and crypto.argon2 (design doc: Deployment, Node
// built-ins). If a Node update makes one of them experimental again, this test
// shows it.
describe('Node built-ins', () => {
  it('use node:sqlite and crypto.argon2 without an experimental warning', async () => {
    const script = `
      const { DatabaseSync } = await import('node:sqlite');
      const { argon2 } = await import('node:crypto');
      new DatabaseSync(':memory:').exec('PRAGMA journal_mode = WAL');
      await new Promise((ok, fail) => argon2('argon2id', {
        message: 'x', nonce: Buffer.alloc(16), memory: 64, passes: 1, parallelism: 1, tagLength: 32,
      }, (e) => (e ? fail(e) : ok())));
    `;
    const { stderr } = await run(process.execPath, ['--input-type=module', '-e', script]);
    expect(stderr).toBe('');
  });
});
