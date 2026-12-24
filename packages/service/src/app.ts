import { join } from 'node:path';
import { getConnInfo } from '@hono/node-server/conninfo';
import {
  CLIENT_VERSION_HEADER,
  outdatedSide,
  PathError,
  PROTOCOL,
  PROTOCOL_HEADER,
  parseProtocol,
  protocolHeader,
} from '@vault-collab/shared';
import { type Context, Hono } from 'hono';
import { logger } from 'hono/logger';
import { secureHeaders } from 'hono/secure-headers';
import { adminPage } from './admin-page.ts';
import { Autosave } from './autosave.ts';
import { type Config, ownUrl } from './config.ts';
import type { Db } from './db.ts';
import { GitignoreRules } from './domain/gitignore.ts';
import { liveBackend } from './domain/live.ts';
import { Mounts } from './domain/mounts.ts';
import { forbidden, HttpError } from './errors.ts';
import { Directory } from './federation/directory.ts';
import { serviceIdentity } from './federation/identity.ts';
import type { Federation } from './federation/peering.ts';
import { federationRoutes } from './federation/routes.ts';
import {
  adminOnly,
  type Deps,
  type Env,
  isBlobUpload,
  isCommit,
  isLargeBody,
  limitBody,
  MAX_BODY_BYTES,
} from './http/context.ts';
import { isCutOff } from './http/transfers.ts';
import { DEFAULT_RATE_LIMITS, RateLimiter, Slots } from './ratelimit.ts';
import { RepoManager } from './repos.ts';
import { accountRoutes, publicAccountRoutes } from './routes/accounts.ts';
import { adminAccountRoutes } from './routes/admin-accounts.ts';
import { adminServiceRoutes } from './routes/admin-service.ts';
import { adminVaultRoutes } from './routes/admin-vaults.ts';
import { liveRoutes } from './routes/live.ts';
import { mountRoutes } from './routes/mounts.ts';
import { pageRoutes } from './routes/pages.ts';
import { peerRoutes } from './routes/peers.ts';
import { repoRoutes } from './routes/repos.ts';
import { shareRoutes } from './routes/shares.ts';
import { snapshotRoutes } from './routes/snapshots.ts';
import { vaultRoutes } from './routes/vaults.ts';
import { hashPassword } from './security.ts';
import { noteClientVersion, sessionUser } from './session.ts';
import { Snapshots } from './snapshots.ts';
import type { Connections } from './status.ts';
import { AuditLog } from './store/audit.ts';
import { mountWithUser } from './store/mounts.ts';
import { insertUser, userCount } from './store/users.ts';
import { clientAddressOf } from './upgrades.ts';
import { Uploads } from './uploads.ts';

// The HTTP part of the service (docs/design/api.md). The sequence of the
// middleware and of the route modules is important.

export { MAX_COMMIT_BODY_BYTES } from './http/context.ts';

/** The routes that a session of a remote user (federation) can use. */
const REMOTE_USER_ROUTES: [string, RegExp][] = [
  ['GET', /^\/me$/],
  ['POST', /^\/logout$/],
  ['GET', /^\/vaults\/\d+\/heads$/],
  ['GET', /^\/mounts\/\d+\/(tree|unsaved)$/],
  ['GET', /^\/mounts\/\d+\/blob\/[0-9a-f]{40}$/],
  ['GET', /^\/mounts\/\d+\/blobs$/],
  ['POST', /^\/mounts\/\d+\/(changes|save|revert|live|ignored)$/],
  ['POST', /^\/mounts\/\d+\/blobs\/[0-9a-f]{40}$/],
];

/** Errors with a message that contains data about the host of a repo (repos.ts). */
const HOST_ERRORS = new Set(['unreachable', 'no_push', 'push_rejected', 'branch_missing', 'repo_unverified']);
const HOST_ERROR_FOR_RECIPIENTS = "the owner's repo is not available now. The owner can see the reason";

/** Without uploads. This is much more than one household uses. */
const BODIES_PER_ADDRESS = 100;

/**
 * Concurrent downloads: for each user or client address, and for all together
 * (docs/design/security.md, File transfers). A download that waits for its
 * client uses some MiB of the memory of the container.
 */
const DOWNLOADS = [6, 12] as const;

export interface AppOptions {
  /** For the status page (main.ts). */
  connections?: () => Connections | null;
}

export function createApp(db: Db, config: Config, options: AppOptions = {}) {
  const app = new Hono<Env>();
  const repos = new RepoManager(db, config);
  const mounts = new Mounts(db, repos);
  const gitignore = new GitignoreRules(repos, mounts);
  const autosave = new Autosave(db, repos);
  const uploads = new Uploads(join(config.dataDir, 'uploads'), repos);
  const snapshots = new Snapshots(db, join(config.dataDir, 'snapshots'), config.masterKey);

  // --- access log --------------------------------------------------------------

  // The log never contains bodies or headers.
  if (config.accessLog) {
    const log = logger((line) => {
      if (line.startsWith('-->')) console.log(line);
    });
    app.use('*', (c, next) => (c.req.path === '/healthz' ? next() : log(c, next)));
  }

  const protocol = () => config.protocol ?? PROTOCOL;

  // --- cache -------------------------------------------------------------------

  // A client must not store the answers of the service. requestUrl of Obsidian
  // uses the HTTP cache of Chromium. That cache keeps all responses on the
  // disk, and a 410 without cache headers stays valid there without a time
  // limit. Note contents also stay in the cache folder after the end of the
  // share.
  app.use('*', async (c, next) => {
    await next();
    if (!c.res.headers.has('cache-control')) c.res.headers.set('cache-control', 'no-store');
    c.res.headers.set(PROTOCOL_HEADER, protocolHeader(protocol()));
  });

  // --- rate limits (docs/design/security.md, Trust boundaries) ----------------

  const limits = { ...DEFAULT_RATE_LIMITS, ...config.rateLimits };
  const commitLimit = new RateLimiter(limits.commitsPerMinute);
  const readLimit = new RateLimiter(limits.readsPerMinute);
  const loginByAddress = new RateLimiter(limits.loginsPerMinute);
  const loginByName = new RateLimiter(limits.loginsPerMinute);
  const pagesByAddress = new RateLimiter(limits.pageRequestsPerMinute);

  const limit = (limiter: RateLimiter, key: string) => {
    const wait = limiter.take(key);
    if (wait > 0) {
      throw new HttpError(429, 'rate_limited', `too many requests. Try again in ${wait} s`, { retry_after: wait });
    }
  };

  const clientAddress = (c: Context): string => {
    let remote: string | undefined;
    try {
      remote = getConnInfo(c).remote.address;
    } catch {
      // there is no socket, for example in tests
    }
    return clientAddressOf(c.req.header('x-forwarded-for'), remote, config.trustProxy === true);
  };

  /** Only the owners of the repo can see its host, its URL or its branch. */
  const aboutHost = (err: HttpError, c: Context): boolean => {
    if (!HOST_ERRORS.has(err.code)) return false;
    const id = /^\/mounts\/(\d{1,15})\//.exec(c.req.path)?.[1];
    return id !== undefined && mountWithUser(db, Number(id))?.kind !== 'root';
  };

  app.onError((err, c) => {
    if (err instanceof HttpError) {
      if (aboutHost(err, c)) return c.json({ error: err.code, message: HOST_ERROR_FOR_RECIPIENTS }, err.status);
      if (err.status === 429) c.header('retry-after', String(err.extra.retry_after));
      return c.json({ error: err.code, message: err.message, ...err.extra }, err.status);
    }
    if (err instanceof PathError) return c.json({ error: 'bad_path', message: err.message, path: err.path }, 400);
    // No client reads this answer, and the error is not in the service.
    if (isCutOff(err)) return c.json({ error: 'cut_off', message: 'the request ended before it was complete' }, 400);
    console.error(err);
    return c.json({ error: 'internal', message: 'internal error' }, 500);
  });

  // --- request bodies --------------------------------------------------------

  // A commit gets its larger limit only after the session check
  // (routes/mounts.ts). Thus, for a client without a session, the service never
  // buffers more than this.
  const smallBody = limitBody(MAX_BODY_BYTES);
  // A client that sends most of a body and then waits uses memory for minutes.
  const bodies = new Slots<string>(BODIES_PER_ADDRESS);
  app.use('*', async (c, next) => {
    if (isLargeBody(c) || c.req.method === 'GET' || c.req.method === 'HEAD') return next();
    const done = bodies.take(clientAddress(c));
    if (!done) throw new HttpError(429, 'rate_limited', 'too many concurrent requests', { retry_after: 10 });
    try {
      return await smallBody(c, next);
    } finally {
      done();
    }
  });

  // --- the service's parts ---------------------------------------------------

  // Live connections stay open after the request that opened them. After each
  // change that can remove access, the live server examines them again.
  const accessListeners = new Set<() => void>();
  const accessChanged = () => {
    for (const listener of accessListeners) listener();
  };

  // Requests from peers have a signature and no session.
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
    gitignore,
    autosave,
    uploads,
    audit: new AuditLog(db),
    federation,
    directory: new Directory(federation),
    snapshots,
    downloads: new Slots<string>(...DOWNLOADS),
    rate: {
      byAddress: (c) => limit(loginByAddress, clientAddress(c)),
      byName: (username) => limit(loginByName, username.toLowerCase()),
    },
    connections: options.connections ?? null,
  };

  // --- without a session -------------------------------------------------------

  app.get('/healthz', (c) => c.json({ ok: true }));

  // The admin page is static files that do not require a session. The page logs
  // in through /login, and only an admin gets access.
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
  // Other files of the folder admin/ are not available.
  const page = adminPage();
  for (const [path, content, type] of [
    ['/admin', page.html, 'text/html; charset=utf-8'],
    ['/admin/admin.css', page.css, 'text/css; charset=utf-8'],
    ['/admin/main.js', page.script, 'text/javascript; charset=utf-8'],
  ] as const) {
    app.get(path, adminHeaders, (c) =>
      c.body(new Uint8Array(content), 200, { 'content-type': type, 'cache-control': 'no-store' }),
    );
  }
  app.get('/admin/', (c) => c.redirect('/admin', 301));
  // Browsers ask for it automatically. Without this route, the answer is 401.
  app.get('/favicon.ico', (c) => c.body(null, 204));

  app.route('/', pageRoutes(deps, pagesByAddress, clientAddress));

  // docs/design/api.md, Versions. The routes above are for browsers, which send
  // no version. All the others are for the plugin, the admin page and the peers.
  app.use('*', async (c, next) => {
    const own = protocol();
    const theirs = parseProtocol(c.req.header(PROTOCOL_HEADER));
    const side = outdatedSide(own, theirs);
    if (side) {
      const [message, outdated] =
        side === 'other'
          ? [`the client has version ${theirs.version} of the protocol. This service needs ${own.oldest}`, 'client']
          : [`this service has version ${own.version} of the protocol. The client needs ${theirs.oldest}`, 'service'];
      throw new HttpError(426, 'protocol_version', message, { outdated });
    }
    await next();
  });

  app.route('/federation/v1', federationRoutes(federation));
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
    // A user of a peer has access to the mounts that are shared with them, and to no other data here.
    if (
      session.user.peer_id !== null &&
      !REMOTE_USER_ROUTES.some(([m, p]) => m === c.req.method && p.test(c.req.path))
    ) {
      throw forbidden('a user of a different service has access only to the folders that are shared with them here');
    }
    await next();
  });

  // After each request that can remove access, the service examines the live
  // connections and the event connections again. A live id, an upload and a
  // question about ignored paths do not remove access. The changes of a device
  // can, when they make a shared folder empty and its share breaks.
  app.use('*', async (c, next) => {
    await next();
    if (c.req.method === 'GET' || c.res.status >= 400 || /\/(live|ignored)$/.test(c.req.path) || isBlobUpload(c))
      return;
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
  app.route('/', snapshotRoutes(deps));

  return {
    app,
    repos,
    autosave,
    uploads,
    snapshots,
    federation,
    live: liveBackend({ db, repos, mounts, config }, accessListeners),
  };
}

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
