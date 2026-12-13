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

// Each promise has its own catch. If one is missing, this line logs the error,
// and the service continues for all the users. An exception without a catch
// ends the process, because its state can be incorrect. The container then
// starts the service again.
process.on('unhandledRejection', (e) => console.error('unhandled rejection:', e));

const config = loadConfig();
mkdirSync(config.dataDir, { recursive: true });
const db = new Db(config.dbFile);
await bootstrapAdmin(db, config);
// The live server and the event server start after the app. Until then, the status page has no numbers for them.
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
// Uploads that a stop interrupted. A change can no longer use them.
await uploads.clear();

// A consistent copy of the database for the backup of the host, at the start
// and then each backupIntervalMs (design doc: Deployment, backups).
const takeSnapshot = () =>
  snapshot(db.raw, config.backupDir).catch((e: unknown) => console.error('database snapshot error:', e));
if (config.backupIntervalMs > 0) {
  void takeSnapshot();
  setInterval(takeSnapshot, config.backupIntervalMs).unref();
}

const server = serve({ fetch: app.fetch, port: config.port }, (info) => {
  console.log(`vault-colab service is available on :${info.port}`);
});
// The repos with automatic saves (design doc: Saved automatically). The service examines them each minute.
setInterval(() => {
  autosave
    .run(new Date(), config.autosaveHour)
    .catch((e: unknown) => console.error('error in the automatic saves:', e));
}, 60_000).unref();
// Uploads that no change used and no device continued.
setInterval(() => {
  uploads.sweep().catch((e: unknown) => console.error('could not remove old uploads:', e));
}, 10 * 60_000).unref();
// Working copies that changed after their last backup, before the service stopped.
void repos.backups.all();

// Live documents share the port. WebSocket upgrades to /live go to Hocuspocus.
const live = new LiveServer(db, liveBackend);
// Edits that a crash left go to Git before a user can open a document again.
await live.recover();
// Events that tell devices to sync immediately, on the same port (design doc: Events).
const events = new EventServer(db, repos, liveBackend.onAccessChange);
servers = { live, events };
routeUpgrades(
  server,
  { [LIVE_PATH]: live.upgrade, [EVENTS_PATH]: events.upgrade },
  { perAddress: UPGRADE_LIMIT_PER_ADDRESS, trustProxy: config.trustProxy === true },
);

// `docker stop` sends SIGTERM. Complete the requests in progress. Then close
// the database to write its WAL into the database file. A request that does not
// end has a limit of 10 seconds.
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    console.log(`${signal}: the service stops`);
    setTimeout(() => process.exit(1), 10_000).unref();
    // Open live documents go into the working copy first. Then each working
    // copy that changed after its last backup goes to its host.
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
