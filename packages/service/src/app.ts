import { readdirSync, readFileSync } from 'node:fs';
import { getConnInfo } from '@hono/node-server/conninfo';
import { CLIENT_VERSION_HEADER, PathError } from '@vault-colab/shared';
import { type Context, Hono } from 'hono';
import { logger } from 'hono/logger';
import { secureHeaders } from 'hono/secure-headers';
import { Autosave } from './autosave.ts';
import { type Config, ownUrl } from './config.ts';
import type { Db } from './db.ts';
import { liveBackend } from './domain/live.ts';
import { Mounts } from './domain/mounts.ts';
import { forbidden, HttpError } from './errors.ts';
import { Directory } from './federation/directory.ts';
import { serviceIdentity } from './federation/identity.ts';
import type { Federation } from './federation/peering.ts';
import { federationRoutes } from './federation/routes.ts';
import { adminOnly, type Deps, type Env, isCommit, isUpload, limitBody, MAX_BODY_BYTES } from './http/context.ts';
import { DEFAULT_RATE_LIMITS, RateLimiter } from './ratelimit.ts';
import { RepoManager } from './repos.ts';
import { accountRoutes, publicAccountRoutes } from './routes/accounts.ts';
import { adminAccountRoutes } from './routes/admin-accounts.ts';
import { adminServiceRoutes } from './routes/admin-service.ts';
import { adminVaultRoutes } from './routes/admin-vaults.ts';
import { liveRoutes } from './routes/live.ts';
import { mountRoutes } from './routes/mounts.ts';
import { peerRoutes } from './routes/peers.ts';
import { repoRoutes } from './routes/repos.ts';
import { shareRoutes } from './routes/shares.ts';
import { vaultRoutes } from './routes/vaults.ts';
import { hashPassword } from './security.ts';
import { noteClientVersion, sessionUser } from './session.ts';
import type { Connections } from './status.ts';
import { AuditLog } from './store/audit.ts';
import { insertUser, userCount } from './store/users.ts';
import { clientAddressOf } from './upgrades.ts';

// The service's HTTP side (design doc: Service API): the middleware every
// request passes, in order, and the route modules, each mounted where it
// belongs in that order. The routes themselves are in routes/, the rules they
// apply in domain/.

export { maxCommitBodyBytes } from './http/context.ts';

/** What a session of a remote user (federation) may do: sync, save and edit live in its mounts. */
const REMOTE_USER_ROUTES: [string, RegExp][] = [
  ['GET', /^\/me$/],
  ['POST', /^\/logout$/],
  ['GET', /^\/vaults\/\d+\/heads$/],
  ['GET', /^\/mounts\/\d+\/(tree|unsaved)$/],
  ['GET', /^\/mounts\/\d+\/blob\/[0-9a-f]{40}$/],
  ['POST', /^\/mounts\/\d+\/(changes|commit|save|revert|live)$/],
];

export interface AppOptions {
  /** The live and event servers' connections, for the status page (main.ts). */
  connections?: () => Connections | null;
}

export function createApp(db: Db, config: Config, options: AppOptions = {}) {
  const app = new Hono<Env>();
  const repos = new RepoManager(db, config);
  const mounts = new Mounts(db, repos);
  const autosave = new Autosave(db, repos);

  // --- access log --------------------------------------------------------------

  // One line per request when it is answered: method, path, status, time. Never
  // bodies or headers. Health checks come every 30 s and are left out.
  if (config.accessLog) {
    const log = logger((line) => {
      if (line.startsWith('-->')) console.log(line);
    });
    app.use('*', (c, next) => (c.req.path === '/healthz' ? next() : log(c, next)));
  }

  // --- caching -----------------------------------------------------------------

  // Nothing the service answers may be stored. Obsidian's requestUrl goes
  // through Chromium's HTTP cache, which keeps every response on disk and
  // treats a 410 without cache headers as fresh forever: a revoked mount's
  // answer would be replayed for any later mount with its id, and note
  // contents would outlive the share in the cache folder.
  app.use('*', async (c, next) => {
    await next();
    if (!c.res.headers.has('cache-control')) c.res.headers.set('cache-control', 'no-store');
  });

  // --- rate limits (design doc: Trust boundaries) -----------------------------

  const limits = { ...DEFAULT_RATE_LIMITS, ...config.rateLimits };
  const commitLimit = new RateLimiter(limits.commitsPerMinute);
  const readLimit = new RateLimiter(limits.readsPerMinute);
  const loginByAddress = new RateLimiter(limits.loginsPerMinute);
  const loginByName = new RateLimiter(limits.loginsPerMinute);

  const limit = (limiter: RateLimiter, key: string) => {
    const wait = limiter.take(key);
    if (wait > 0) {
      throw new HttpError(429, 'rate_limited', `too many requests; try again in ${wait} s`, { retry_after: wait });
    }
  };

  const clientAddress = (c: Context): string => {
    let remote: string | undefined;
    try {
      remote = getConnInfo(c).remote.address;
    } catch {
      // no socket, as in tests
    }
    return clientAddressOf(c.req.header('x-forwarded-for'), remote, config.trustProxy === true);
  };

  app.onError((err, c) => {
    if (err instanceof HttpError) {
      if (err.status === 429) c.header('retry-after', String(err.extra.retry_after));
      return c.json({ error: err.code, message: err.message, ...err.extra }, err.status);
    }
    if (err instanceof PathError) return c.json({ error: 'bad_path', message: err.message, path: err.path }, 400);
    console.error(err);
    return c.json({ error: 'internal', message: 'internal error' }, 500);
  });

  // --- request bodies --------------------------------------------------------

  // A commit gets its larger limit only after the session check (routes/mounts.ts),
  // so a client without a session never makes the service buffer more than this.
  const smallBody = limitBody(MAX_BODY_BYTES);
  app.use('*', (c, next) => (isUpload(c) ? next() : smallBody(c, next)));

  // --- the service's parts ---------------------------------------------------

  // Live connections outlive the request that opened them: after any change
  // that may take access away, the live server checks them again.
  const accessListeners = new Set<() => void>();
  const accessChanged = () => {
    for (const listener of accessListeners) listener();
  };

  // Federation: requests from peers, signed instead of carrying a session.
  const federation: Federation = {
    db,
    identity: serviceIdentity(db, config),
    url: ownUrl(config),
    accessChanged,
  };

  const deps: Deps = {
    db,
    config,
    repos,
    mounts,
    autosave,
    audit: new AuditLog(db),
    federation,
    directory: new Directory(federation),
    rate: {
      byAddress: (c) => limit(loginByAddress, clientAddress(c)),
      byName: (username) => limit(loginByName, username.toLowerCase()),
    },
    connections: options.connections ?? null,
  };

  // --- without a session -------------------------------------------------------

  app.get('/healthz', (c) => c.json({ ok: true }));
  app.route('/federation/v1', federationRoutes(federation));

  // The admin page (design doc: Accounts): static files, served without a
  // session; the page logs in through /login and only an admin gets further.
  const adminHeaders = secureHeaders({
    contentSecurityPolicy: {
      defaultSrc: ["'none'"],
      scriptSrc: ["'self'"],
      styleSrc: ["'self'"],
      connectSrc: ["'self'"],
      imgSrc: ["'self'"],
      formAction: ["'self'"],
      frameAncestors: ["'none'"],
      baseUri: ["'none'"],
    },
    xFrameOptions: 'DENY',
    referrerPolicy: 'no-referrer',
  });
  // The page, its style, and its modules (admin/*.js); never its tsconfig.json.
  const adminDir = new URL('./admin/', import.meta.url);
  const adminFiles: [string, string, string][] = [
    ['/admin', 'index.html', 'text/html; charset=utf-8'],
    ['/admin/admin.css', 'admin.css', 'text/css; charset=utf-8'],
    ...readdirSync(adminDir)
      .filter((f) => f.endsWith('.js'))
      .map((f): [string, string, string] => [`/admin/${f}`, f, 'text/javascript; charset=utf-8']),
  ];
  for (const [path, file, type] of adminFiles) {
    const content = readFileSync(new URL(file, adminDir));
    app.get(path, adminHeaders, (c) =>
      c.body(new Uint8Array(content), 200, { 'content-type': type, 'cache-control': 'no-store' }),
    );
  }
  app.get('/admin/', (c) => c.redirect('/admin', 301));
  // Browsers ask for it on their own; without this it would answer 401.
  app.get('/favicon.ico', (c) => c.body(null, 204));

  app.route('/', publicAccountRoutes(deps));

  // --- the session -------------------------------------------------------------

  app.use('*', async (c, next) => {
    const header = c.req.header('authorization') ?? '';
    const m = /^Bearer (.+)$/.exec(header);
    const session = m ? sessionUser(db, m[1]!) : null;
    if (!session) throw new HttpError(401, 'unauthenticated');
    c.set('user', session.user);
    c.set('sessionHash', session.sessionHash);
    noteClientVersion(db, session.sessionHash, session.clientVersion, c.req.header(CLIENT_VERSION_HEADER));
    limit(isCommit(c) ? commitLimit : readLimit, String(session.user.id));
    // A user of a peer (federation) reaches the mounts shared with them, and nothing else here.
    if (
      session.user.peer_id !== null &&
      !REMOTE_USER_ROUTES.some(([m, p]) => m === c.req.method && p.test(c.req.path))
    ) {
      throw forbidden('a user of another service reaches only the folders shared with them here');
    }
    await next();
  });

  // Any request that may have taken access away rechecks the live and event
  // connections. A live id takes nothing away; a device's changes can, when
  // they empty a shared folder and its share breaks.
  app.use('*', async (c, next) => {
    await next();
    if (c.req.method === 'GET' || c.res.status >= 400 || c.req.path.endsWith('/live')) return;
    accessChanged();
  });

  app.use('/admin/*', adminOnly);

  app.route('/', accountRoutes(deps));
  app.route('/', adminAccountRoutes(deps));
  app.route('/', adminServiceRoutes(deps));
  app.route('/', adminVaultRoutes(deps));
  app.route('/', peerRoutes(deps));
  app.route('/', vaultRoutes(deps));
  app.route('/', repoRoutes(deps));
  app.route('/', shareRoutes(deps));
  app.route('/', mountRoutes(deps));
  app.route('/', liveRoutes(deps));

  return { app, repos, autosave, live: liveBackend({ db, repos, mounts, config }, accessListeners) };
}

/** Create the first admin when the database has no users (design doc: Accounts). */
export async function bootstrapAdmin(db: Db, config: Config): Promise<void> {
  if (userCount(db) > 0 || !config.adminPassword) return;
  insertUser(db, {
    username: 'admin',
    passwordHash: await hashPassword(config.adminPassword),
    authorName: 'Admin',
    authorEmail: `admin@users.noreply.${config.publicHost}`,
    isAdmin: true,
  });
}
