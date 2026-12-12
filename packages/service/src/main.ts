import { mkdirSync } from 'node:fs';
import { serve } from '@hono/node-server';
import { EVENTS_PATH, LIVE_PATH } from '@vault-colab/shared';
import { bootstrapAdmin, createApp } from './app.ts';
import { snapshot } from './backup.ts';
import { loadConfig } from './config.ts';
import { Db } from './db.ts';
import { EventServer } from './events.ts';
import { LiveServer } from './live.ts';
import { routeUpgrades, UPGRADE_LIMIT_PER_ADDRESS } from './upgrades.ts';

// Every promise has its own catch; one that was missed is logged here and must
// not end the service for everyone. An exception nobody caught still does: the
// process may be in any state, and the container starts it again.
process.on('unhandledRejection', (e) => console.error('unhandled rejection:', e));

const config = loadConfig();
mkdirSync(config.dataDir, { recursive: true });
const db = new Db(config.dbFile);
await bootstrapAdmin(db, config);
// The live and event servers start after the app; until then the status page has no counts.
let servers: { live: LiveServer; events: EventServer } | null = null;
const {
  app,
  repos,
  autosave,
  uploads,
  live: liveBackend,
} = createApp(db, config, {
  connections: () => (servers ? { live: servers.live.stats(), events: servers.events.stats() } : null),
});
// Uploads a stop cut short: no change can name them any more.
await uploads.clear();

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
// Repos that save by themselves (design doc: Saved automatically), checked every minute.
setInterval(() => {
  autosave
    .run(new Date(), config.autosaveHour)
    .catch((e: unknown) => console.error('the round of automatic saves failed:', e));
}, 60_000).unref();
// Uploads nobody named or went on with.
setInterval(() => {
  uploads.sweep().catch((e: unknown) => console.error('clearing old uploads failed:', e));
}, 10 * 60_000).unref();
// Working copies that changed after their last backup, before the service stopped.
void repos.backups.all();

// Live documents share the port: WebSocket upgrades to /live go to Hocuspocus.
const live = new LiveServer(db, liveBackend);
// Edits a crash left behind go to Git before anyone can open a document again.
await live.recover();
// Events that tell devices to sync now, on the same port (design doc: Events).
const events = new EventServer(db, repos, liveBackend.onAccessChange);
servers = { live, events };
routeUpgrades(
  server,
  { [LIVE_PATH]: live.upgrade, [EVENTS_PATH]: events.upgrade },
  { perAddress: UPGRADE_LIMIT_PER_ADDRESS, trustProxy: config.trustProxy === true },
);

// `docker stop` sends SIGTERM: finish the requests in flight, then close the
// database so its WAL is checkpointed. A request that hangs gets 10 seconds.
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    console.log(`${signal}: shutting down`);
    setTimeout(() => process.exit(1), 10_000).unref();
    // Open live documents go into the working copy first, and every working
    // copy changed since its last backup goes to its host.
    void live
      .close()
      .then(() => {
        events.close();
        return repos.backups.flush();
      })
      .then(() => {
        server.close(() => {
          db.close();
          process.exit(0);
        });
        if ('closeIdleConnections' in server) server.closeIdleConnections();
      });
  });
}
