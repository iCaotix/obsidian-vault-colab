import { mkdirSync } from 'node:fs';
import { serve } from '@hono/node-server';
import { bootstrapAdmin, createApp } from './app.ts';
import { snapshot } from './backup.ts';
import { loadConfig } from './config.ts';
import { Db } from './db.ts';
import { LiveServer } from './live.ts';

const config = loadConfig();
mkdirSync(config.dataDir, { recursive: true });
const db = new Db(config.dbFile);
await bootstrapAdmin(db, config);
const { app, live: liveBackend } = createApp(db, config);

// A consistent copy of the database for the host's backup, at startup and then
// every backupIntervalMs (design doc: Deployment, backups).
const takeSnapshot = () =>
  snapshot(db.raw, config.backupDir).catch((e: unknown) => console.error('database snapshot failed:', e));
if (config.backupIntervalMs > 0) {
  void takeSnapshot();
  setInterval(takeSnapshot, config.backupIntervalMs).unref();
}

const server = serve({ fetch: app.fetch, port: config.port }, (info) => {
  console.log(`vault-colab service listening on :${info.port}`);
});
// Live documents share the port: WebSocket upgrades to /live go to Hocuspocus.
const live = new LiveServer(db, liveBackend);
// Edits a crash left behind go to Git before anyone can open a document again.
await live.recover();
live.attach(server);

// `docker stop` sends SIGTERM: finish the requests in flight, then close the
// database so its WAL is checkpointed. A request that hangs gets 10 seconds.
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    console.log(`${signal}: shutting down`);
    setTimeout(() => process.exit(1), 10_000).unref();
    // Open live documents are committed first (design doc: Live co-editing).
    void live.close().then(() => {
      server.close(() => {
        db.close();
        process.exit(0);
      });
      if ('closeIdleConnections' in server) server.closeIdleConnections();
    });
  });
}
