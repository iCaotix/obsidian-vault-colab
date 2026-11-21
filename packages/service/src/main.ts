import { mkdirSync } from 'node:fs';
import { serve } from '@hono/node-server';
import { bootstrapAdmin, createApp } from './app.ts';
import { loadConfig } from './config.ts';
import { Db } from './db.ts';

const config = loadConfig();
mkdirSync(config.dataDir, { recursive: true });
const db = new Db(config.dbFile);
await bootstrapAdmin(db, config);
const { app } = createApp(db, config);

serve({ fetch: app.fetch, port: config.port }, (info) => {
  console.log(`vault-colab service listening on :${info.port}`);
});
