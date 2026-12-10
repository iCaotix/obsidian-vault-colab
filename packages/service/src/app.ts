import { readFileSync } from 'node:fs';
import { getConnInfo } from '@hono/node-server/conninfo';
import {
  type ChangeOp,
  caseCollisions,
  gitBlobSha,
  type HeadsResponse,
  ignoreMatcher,
  ignoreProblems,
  LIMITS,
  type LiveResponse,
  type MeResponse,
  type MountInfo,
  mountIgnore,
  normalizeFolderPath,
  normalizeRelPath,
  type OfferedShareInfo,
  type OwnedShareInfo,
  PathError,
  type RevertResponse,
  type SaveResponse,
  type SessionInfo,
  type SetupResponse,
  type ShareMode,
  type ShareState,
  type TreeResponse,
  toMountPath,
  topLevelFolder,
  toRepoPath,
  type UnsavedFile,
  type UnsavedResponse,
  type UserInfo,
  type VaultInfo,
} from '@vault-colab/shared';
import { type Context, Hono, type MiddlewareHandler } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { logger } from 'hono/logger';
import { secureHeaders } from 'hono/secure-headers';
import { z } from 'zod';
import { AuditLog } from './audit.ts';
import { type Config, ownUrl } from './config.ts';
import { type Db, inDays, now } from './db.ts';
import { badRequest, conflict, forbidden, HttpError, notFound } from './errors.ts';
import { Directory } from './federation/directory.ts';
import { serviceIdentity } from './federation/identity.ts';
import { createPeerInvite, endPeeringWith, type Federation, peerInfo, redeemPeerInvite } from './federation/peering.ts';
import { federationRoutes } from './federation/routes.ts';
import { endSessionsAtPeers, makeAssertion } from './federation/sessions.ts';
import {
  acceptOffer,
  endIdleRemoteSessions,
  leaveOffer,
  ownOffer,
  parseAddress,
  remoteOffersOf,
  remoteRecipient,
  sendOffer,
  sendOfferChange,
} from './federation/shares.ts';
import type { PeerRow } from './federation/sign.ts';
import { type CheckedChange, ConflictError } from './git/commit.ts';
import { allowedHosts, privateHostProblem, repoHost } from './git/hosts.ts';
import { generateDeployKey, parseSshTarget } from './git/ssh.ts';
import type { LiveBackend, LiveGrant } from './live.ts';
import { DEFAULT_RATE_LIMITS, RateLimiter } from './ratelimit.ts';
import { RepoManager, type RepoRow } from './repos.ts';
import { encryptSecret, hashPassword, liveDocumentId, randomToken, tokenHash, verifyPassword } from './security.ts';
import { CLIENT_VERSION_HEADER, createSession, noteClientVersion, sessionUser, type UserRow } from './session.ts';
import { createSetupLink, takeSetupCode } from './setup.ts';
import { type Connections, cgroupMemory, snapshotInfo } from './status.ts';
import { clientAddressOf } from './upgrades.ts';

interface VaultRow {
  id: number;
  user_id: number;
  name: string;
}

interface MountRow {
  id: number;
  vault_id: number;
  kind: 'root' | 'share' | 'remote';
  repo_id: number | null;
  share_id: number | null;
  /** Remote mounts: their offer, and the mount at the owning service. */
  offer_id: number | null;
  remote_mount_id: number | null;
  name: string | null;
}

interface ShareRow {
  id: number;
  repo_id: number;
  path: string;
  created_by: number;
  recipient_id: number;
  mode: ShareMode;
  state: ShareState;
}

type Env = { Variables: { user: UserRow; sessionHash: string } };

const INVITE_DAYS = 7;

/** What a session of a remote user (federation) may do: sync, save and edit live in its mounts. */
const REMOTE_USER_ROUTES: [string, RegExp][] = [
  ['GET', /^\/me$/],
  ['POST', /^\/logout$/],
  ['GET', /^\/vaults\/\d+\/heads$/],
  ['GET', /^\/mounts\/\d+\/(tree|unsaved)$/],
  ['GET', /^\/mounts\/\d+\/blob\/[0-9a-f]{40}$/],
  ['POST', /^\/mounts\/\d+\/(changes|commit|save|revert|live)$/],
];

const username = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{1,38}$/, 'letters, digits, . _ -, 2 to 39 characters');
const password = z.string().min(10).max(1024);
const email = z.email().max(254);
const id = z.coerce.number().int().positive();

const RegisterBody = z.object({
  invite: z.string().min(1),
  username,
  password,
  author_name: z.string().min(1).max(200),
  author_email: email.optional(),
});
const LoginBody = z.object({ username: z.string(), password: z.string(), device_name: z.string().min(1).max(200) });
const SetupBody = z.object({ code: z.string().min(1).max(200), device_name: z.string().min(1).max(200) });
const authorName = z.string().min(1).max(200);
const CreateUserBody = z.object({
  username,
  author_name: authorName,
  author_email: email.optional(),
  is_admin: z.boolean().optional(),
  /** A first vault for the account, which its setup link then names. */
  vault: z.string().min(1).max(200).optional(),
});
const SetupLinkBody = z.object({ vault_id: id.nullable().optional(), reset: z.boolean().optional() });
const PatchUserBody = z.object({
  author_name: authorName.optional(),
  author_email: email.optional(),
  is_admin: z.boolean().optional(),
});
const InviteBody = z.object({ label: z.string().trim().max(200).optional() });
const PatchMeBody = z.object({
  author_name: z.string().min(1).max(200).optional(),
  author_email: email.optional(),
  password: z.object({ current: z.string(), new: password }).optional(),
});
const RedeemPeerBody = z.object({ url: z.string().min(1).max(2000), code: z.string().min(1).max(200) });
const NameBody = z.object({ name: z.string().min(1).max(200) });
const RootBody = z.object({ repo_id: id.nullable() });
const RepoBody = z.object({
  url: z.string().min(1).max(2000),
  branch: z
    .string()
    .regex(/^[A-Za-z0-9._/-]+$/)
    .max(200)
    .default('main'),
  auth_kind: z.enum(['ssh', 'https', 'none']),
  username: z.string().optional(),
  token: z.string().optional(),
});
const PatchRepoBody = z.object({
  url: z.string().min(1).max(2000).optional(),
  branch: z
    .string()
    .regex(/^[A-Za-z0-9._/-]+$/)
    .max(200)
    .optional(),
  size_alert_step: z
    .number()
    .int()
    .min(1024 * 1024)
    .optional(),
  rotate_key: z.boolean().optional(),
  autosave: z.enum(['night', 'idle', 'off']).optional(),
  autosave_idle_minutes: z
    .number()
    .int()
    .min(10)
    .max(7 * 24 * 60)
    .optional(),
  ignore: z.string().max(20_000).optional(),
  username: z.string().optional(),
  token: z.string().optional(),
});
/** accept_history: take a repo whose history does not contain the head the service last saw. */
const VerifyBody = z.object({ accept_history: z.boolean().optional() });
const mountPaths = z.array(z.string().min(1).max(4096)).max(10_000);
const SaveBody = z.object({ paths: mountPaths.optional(), message: z.string().max(10_000).optional() });
const RevertBody = z.object({ paths: mountPaths.min(1) });
const OwnerBody = z.object({ username });
/** A recipient is a username here, or `name@server` for a user of a peer service (federation). */
const recipient = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{1,38}(@[A-Za-z0-9][A-Za-z0-9.-]{0,62})?$/, 'a username, or name@server');
const ShareBody = z.object({ repo_id: id, path: z.string().min(1), recipient, mode: z.enum(['rw', 'ro']) });
const PatchShareBody = z.object({ mode: z.enum(['rw', 'ro']) });
const MountBody = z.object({ vault_id: id, name: z.string().min(1).max(200) });
const ChangeBody = z.discriminatedUnion('op', [
  z.object({ op: z.literal('create'), path: z.string(), content: z.string() }),
  z.object({ op: z.literal('update'), path: z.string(), sha: z.string(), content: z.string() }),
  z.object({ op: z.literal('delete'), path: z.string(), sha: z.string() }),
  z.object({
    op: z.literal('rename'),
    from_path: z.string(),
    path: z.string(),
    sha: z.string(),
    content: z.string().optional(),
  }),
]);
const LiveBody = z.object({ path: z.string().min(1).max(4096) });
const CommitBody = z.object({
  changes: z.array(ChangeBody).min(1).max(LIMITS.maxChangesPerCommit),
});

async function body<T extends z.ZodType>(c: Context, schema: T): Promise<z.infer<T>> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    throw badRequest('body is not JSON');
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw badRequest(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
  return parsed.data;
}

/** Like body(), for endpoints whose body may be left out entirely. */
async function optionalBody<T extends z.ZodType>(c: Context, schema: T): Promise<z.infer<T>> {
  const text = await c.req.text();
  if (text.trim() === '') return schema.parse({});
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw badRequest('body is not JSON');
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw badRequest(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
  return parsed.data;
}

/** Requests that write: into the working copy, or a save. */
const isCommit = (c: Context) =>
  c.req.method === 'POST' && /^\/mounts\/[^/]+\/(commit|changes|save|revert)$/.test(c.req.path);
/** Requests whose body carries file content. */
const isUpload = (c: Context) => c.req.method === 'POST' && /^\/mounts\/[^/]+\/(commit|changes)$/.test(c.req.path);

/** Every request body except a commit's; the largest legitimate one is a few KB. */
const MAX_BODY_BYTES = 64 * 1024;
/** Room for a commit's JSON around its base64: 50 changes with their paths, shas and keys. */
const COMMIT_JSON_ROOM = 1024 * 1024;

/**
 * The largest commit body: the larger of the per-request budget and the
 * maximum file size, as base64, plus room for the JSON around it.
 */
export function maxCommitBodyBytes(maxFileBytes: number): number {
  return Math.ceil(Math.max(LIMITS.maxCommitBytes, maxFileBytes) / 3) * 4 + COMMIT_JSON_ROOM;
}

/** Refuses a larger body with 413 before reading the rest of it (hono/body-limit). */
const limitBody = (maxSize: number): MiddlewareHandler =>
  bodyLimit({
    maxSize,
    onError: () => {
      throw new HttpError(413, 'body_too_large', `the request body is larger than ${maxSize} bytes`);
    },
  });

function param(c: Context, name: string): number {
  const parsed = id.safeParse(c.req.param(name));
  if (!parsed.success) throw notFound();
  return parsed.data;
}

export function createApp(db: Db, config: Config, repos = new RepoManager(db, config)) {
  const app = new Hono<Env>();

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

  // --- helpers ---------------------------------------------------------------

  const userInfo = (u: UserRow): UserInfo => ({
    id: u.id,
    username: u.username,
    author_name: u.author_name,
    author_email: u.author_email,
    is_admin: u.is_admin === 1,
  });

  const userByName = (name: string) =>
    db.get<UserRow>("SELECT * FROM users WHERE username = ? AND state = 'active'", name);

  const isOwner = (repoId: number, userId: number) =>
    db.get('SELECT 1 AS x FROM repo_owners WHERE repo_id = ? AND user_id = ?', repoId, userId) !== undefined;

  const ownedRepo = (repoId: number, userId: number): RepoRow => {
    const row = repos.row(repoId);
    if (!row || !isOwner(repoId, userId)) throw notFound();
    return row;
  };

  const ownVault = (vaultId: number, userId: number): VaultRow => {
    const v = db.get<VaultRow>('SELECT * FROM vaults WHERE id = ? AND user_id = ?', vaultId, userId);
    if (!v) throw notFound();
    return v;
  };

  /** The vault's top-level folders that are mounts of their own: shares, and shares from peers. */
  const shareMountNames = (vaultId: number) =>
    db
      .all<{ name: string }>("SELECT name FROM mounts WHERE vault_id = ? AND kind IN ('share', 'remote')", vaultId)
      .map((m) => m.name);

  const rootRepoOfVault = (vaultId: number) => {
    const m = db.get<MountRow>("SELECT * FROM mounts WHERE vault_id = ? AND kind = 'root'", vaultId);
    return m?.repo_id ? repos.row(m.repo_id) : undefined;
  };

  async function topLevelFolders(row: RepoRow): Promise<Set<string>> {
    const { repo, head } = await repos.fresh(row);
    if (!head) return new Set();
    const names = new Set<string>();
    for (const e of await repo.listTree(head)) {
      const top = topLevelFolder(e.path);
      if (top) names.add(top.toLowerCase());
    }
    return names;
  }

  // --- request bodies --------------------------------------------------------

  // A commit gets its larger limit only after the session check, below, so a
  // client without a session never makes the service buffer more than this.
  const smallBody = limitBody(MAX_BODY_BYTES);
  app.use('*', (c, next) => (isUpload(c) ? next() : smallBody(c, next)));
  const commitBody = limitBody(maxCommitBodyBytes(config.maxFileBytes));

  const audit = new AuditLog(db);

  /** What only main.ts knows: the live and event servers, which start after the app. */
  const runtime: { connections: (() => Connections) | null } = { connections: null };

  // --- public ----------------------------------------------------------------

  app.get('/healthz', (c) => c.json({ ok: true }));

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
  for (const [path, file, type] of [
    ['/admin', 'index.html', 'text/html; charset=utf-8'],
    ['/admin/admin.js', 'admin.js', 'text/javascript; charset=utf-8'],
    ['/admin/admin.css', 'admin.css', 'text/css; charset=utf-8'],
  ] as const) {
    const content = readFileSync(new URL(`./admin/${file}`, import.meta.url));
    app.get(path, adminHeaders, (c) =>
      c.body(new Uint8Array(content), 200, { 'content-type': type, 'cache-control': 'no-store' }),
    );
  }
  app.get('/admin/', (c) => c.redirect('/admin', 301));
  // Browsers ask for it on their own; without this it would answer 401.
  app.get('/favicon.ico', (c) => c.body(null, 204));

  app.post('/register', async (c) => {
    limit(loginByAddress, clientAddress(c));
    const b = await body(c, RegisterBody);
    const hash = tokenHash(b.invite);
    const pwHash = await hashPassword(b.password);
    const user = db.tx(() => {
      const invite = db.get<{ id: number; created_by: number; expires_at: string; used_at: string | null }>(
        'SELECT * FROM invites WHERE token_hash = ?',
        hash,
      );
      // used_at, not used_by: an account deleted later leaves its invite used, by no one.
      if (!invite || invite.used_at !== null || invite.expires_at < now()) {
        throw new HttpError(403, 'invalid_invite', 'the invite is unknown, used or expired');
      }
      if (db.get('SELECT 1 AS x FROM users WHERE username = ?', b.username)) throw conflict('username_taken');
      const { id: userId } = db.run(
        'INSERT INTO users (username, password_hash, author_name, author_email, invited_by, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        b.username,
        pwHash,
        b.author_name,
        b.author_email ?? `${b.username.toLowerCase()}@users.noreply.${config.publicHost}`,
        invite.created_by,
        now(),
      );
      db.run('UPDATE invites SET used_by = ?, used_at = ? WHERE id = ?', userId, now(), invite.id);
      return db.get<UserRow>('SELECT * FROM users WHERE id = ?', userId)!;
    });
    audit.record(user.username, 'account.registered', user.username, 'with an invite');
    return c.json(userInfo(user), 201);
  });

  app.post('/login', async (c) => {
    limit(loginByAddress, clientAddress(c));
    const b = await body(c, LoginBody);
    limit(loginByName, b.username.toLowerCase());
    // A remote user (federation) has no password here: they log in at their own service.
    const found = userByName(b.username);
    const user = found && found.peer_id === null ? found : undefined;
    // Verify against a dummy hash for unknown users so timing does not reveal them.
    const ok = await verifyPassword(b.password, user?.password_hash ?? DUMMY_HASH);
    if (!user || !ok) {
      // An unknown name is left out: it may be a password typed into the wrong field.
      if (user) audit.record(null, 'login.failed', user.username, 'wrong password');
      else audit.record(null, 'login.failed', null, 'unknown username');
      throw new HttpError(401, 'invalid_login', 'wrong username or password');
    }
    const token = createSession(db, user.id, b.device_name);
    audit.record(user.username, 'login', b.device_name);
    return c.json({ token, user: userInfo(user) });
  });

  /**
   * A setup link, opened on a device: its one-time code for a session there,
   * and the vault the admin made it for (design doc: Accounts, setup links).
   */
  app.post('/setup', async (c) => {
    limit(loginByAddress, clientAddress(c));
    const b = await body(c, SetupBody);
    const taken = db.tx(() => {
      const row = takeSetupCode(db, b.code, b.device_name);
      return row ? { row, token: createSession(db, row.user_id, b.device_name) } : null;
    });
    if (!taken) {
      audit.record(null, 'login.failed', null, 'a setup link that is unknown, used or expired');
      throw new HttpError(403, 'invalid_setup_code', 'the setup link is unknown, used or expired');
    }
    const user = db.get<UserRow>('SELECT * FROM users WHERE id = ?', taken.row.user_id)!;
    audit.record(user.username, 'login.setup_link', b.device_name);
    const vault =
      taken.row.vault_id === null
        ? undefined
        : db.get<{ id: number }>('SELECT id FROM vaults WHERE id = ? AND user_id = ?', taken.row.vault_id, user.id);
    return c.json({ token: taken.token, user: userInfo(user), vault_id: vault?.id ?? null } satisfies SetupResponse);
  });

  // --- session ---------------------------------------------------------------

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
  // connections. Commits and live ids take nothing away.
  app.use('*', async (c, next) => {
    await next();
    if (c.req.method === 'GET' || c.res.status >= 400 || /\/(commit|live)$/.test(c.req.path)) return;
    accessChanged();
  });

  const requireAdmin = (c: Context<Env>) => {
    if (c.get('user').is_admin !== 1) throw forbidden('admins only');
  };

  app.post('/logout', (c) => {
    db.run('DELETE FROM sessions WHERE token_hash = ?', c.get('sessionHash'));
    return c.body(null, 204);
  });

  app.get('/sessions', (c) => {
    const sessions = db
      .all<Omit<SessionInfo, 'current'> & { token_hash: string }>(
        `SELECT id, token_hash, device_name, created_at, last_used_at, expires_at FROM sessions
         WHERE user_id = ? AND expires_at >= ? ORDER BY last_used_at DESC`,
        c.get('user').id,
        now(),
      )
      .map(({ token_hash, ...s }): SessionInfo => ({ ...s, current: token_hash === c.get('sessionHash') }));
    return c.json(sessions);
  });

  /** End one of my sessions, e.g. of a lost device; ending the current one is a logout. */
  app.delete('/sessions/:id', (c) => {
    const user = c.get('user');
    const ended = db.get<{ device_name: string }>(
      'SELECT device_name FROM sessions WHERE id = ? AND user_id = ?',
      param(c, 'id'),
      user.id,
    );
    const r = db.run('DELETE FROM sessions WHERE id = ? AND user_id = ?', param(c, 'id'), user.id);
    if (r.changes === 0) throw notFound();
    audit.record(user.username, 'session.ended', user.username, ended?.device_name ?? null);
    return c.body(null, 204);
  });

  app.get('/me', (c) => {
    const user = c.get('user');
    const vaults: VaultInfo[] = db
      .all<VaultRow>('SELECT * FROM vaults WHERE user_id = ? ORDER BY name', user.id)
      .map((v) => ({ id: v.id, name: v.name, mounts: mountsOf(v.id) }));
    const repoRows = db.all<RepoRow>(
      'SELECT r.* FROM repos r JOIN repo_owners o ON o.repo_id = r.id WHERE o.user_id = ? ORDER BY r.id',
      user.id,
    );
    const owned: OwnedShareInfo[] = db
      .all<ShareRow & { recipient: string }>(
        `SELECT s.*, u.username AS recipient FROM shares s
         JOIN repo_owners o ON o.repo_id = s.repo_id AND o.user_id = ?
         JOIN users u ON u.id = s.recipient_id
         WHERE s.state != 'revoked' ORDER BY s.id`,
        user.id,
      )
      .map((s) => ({
        id: s.id,
        repo_id: s.repo_id,
        path: s.path,
        recipient: s.recipient,
        mode: s.mode,
        state: s.state,
      }));
    const offered: OfferedShareInfo[] = db
      .all<ShareRow & { shared_by: string }>(
        `SELECT s.*, u.username AS shared_by FROM shares s JOIN users u ON u.id = s.created_by
         WHERE s.recipient_id = ? AND s.state IN ('offered', 'active', 'broken') ORDER BY s.id`,
        user.id,
      )
      .map((s) => ({
        id: s.id,
        shared_by: s.shared_by,
        folder_name: s.path.slice(0, -1).split('/').pop() ?? s.path,
        mode: s.mode,
        state: s.state,
      }));
    const me: MeResponse = {
      limits: {
        max_file_bytes: config.maxFileBytes,
        max_commit_bytes: LIMITS.maxCommitBytes,
        max_changes_per_commit: LIMITS.maxChangesPerCommit,
      },
      user: userInfo(user),
      vaults,
      repos: repoRows.map((r) => repos.info(r)),
      shares_owned: owned,
      shares_offered: offered,
      remote_offers: remoteOffersOf(db, user.id),
    };
    return c.json(me);
  });

  function mountsOf(vaultId: number): MountInfo[] {
    const rows = db.all<MountRow>('SELECT * FROM mounts WHERE vault_id = ? ORDER BY kind, name', vaultId);
    return rows.map((m): MountInfo => {
      if (m.kind === 'remote') {
        // A share from a peer's user: served by that service, reached with a session there.
        const o = db.get<{
          mode: ShareMode;
          state: string;
          shared_by: string;
          peer_id: number;
          name: string;
          url: string;
          peer_state: string;
        }>(
          `SELECT o.mode, o.state, o.shared_by, o.peer_id, p.name, p.url, p.state AS peer_state
           FROM remote_offers o JOIN peers p ON p.id = o.peer_id WHERE o.id = ?`,
          m.offer_id!,
        )!;
        return {
          id: m.id,
          kind: 'remote',
          name: m.name,
          mode: o.mode,
          shared_by: o.shared_by,
          repo_id: null,
          share_id: null,
          state: o.state === 'revoked' || o.peer_state !== 'active' ? 'revoked' : 'active',
          service: { id: o.peer_id, name: o.name, url: o.url },
          remote_mount_id: m.remote_mount_id!,
          offer_id: m.offer_id!,
        };
      }
      if (m.kind === 'root') {
        const repo = repos.row(m.repo_id!);
        return {
          id: m.id,
          kind: 'root',
          name: null,
          mode: 'rw',
          shared_by: null,
          repo_id: m.repo_id,
          share_id: null,
          state: repo!.state,
        };
      }
      const s = db.get<ShareRow & { shared_by: string }>(
        'SELECT s.*, u.username AS shared_by FROM shares s JOIN users u ON u.id = s.created_by WHERE s.id = ?',
        m.share_id!,
      )!;
      return {
        id: m.id,
        kind: 'share',
        name: m.name,
        mode: s.mode,
        shared_by: s.shared_by,
        repo_id: null,
        share_id: s.id,
        state: s.state,
      };
    });
  }

  app.patch('/me', async (c) => {
    const user = c.get('user');
    const b = await body(c, PatchMeBody);
    if (b.password) {
      // An account without a password (setup links only) sets its first one without it.
      if (user.password_hash !== '' && !(await verifyPassword(b.password.current, user.password_hash))) {
        throw forbidden('wrong current password');
      }
      const hash = await hashPassword(b.password.new);
      // A new password is how a lost device is shut out: every other session
      // ends, here and at peers, and their sockets close (accessChanged).
      db.tx(() => {
        db.run('UPDATE users SET password_hash = ? WHERE id = ?', hash, user.id);
        db.run('DELETE FROM sessions WHERE user_id = ? AND token_hash != ?', user.id, c.get('sessionHash'));
      });
      if (user.peer_id === null) await endSessionsAtPeers(federation, user.username);
      audit.record(user.username, 'account.password_changed', user.username, 'every other session ended');
    }
    if (b.author_name) db.run('UPDATE users SET author_name = ? WHERE id = ?', b.author_name, user.id);
    if (b.author_email) db.run('UPDATE users SET author_email = ? WHERE id = ?', b.author_email, user.id);
    if (b.author_name || b.author_email) {
      audit.record(user.username, 'account.changed', user.username, authorChange(b));
    }
    return c.json(userInfo(db.get<UserRow>('SELECT * FROM users WHERE id = ?', user.id)!));
  });

  // --- admin -----------------------------------------------------------------

  app.post('/invites', async (c) => {
    requireAdmin(c);
    const { label } = await optionalBody(c, InviteBody);
    const token = randomToken(24);
    const expires = inDays(INVITE_DAYS);
    const { id: inviteId } = db.run(
      'INSERT INTO invites (token_hash, created_by, created_at, expires_at, label) VALUES (?, ?, ?, ?, ?)',
      tokenHash(token),
      c.get('user').id,
      now(),
      expires,
      label || null,
    );
    audit.record(c.get('user').username, 'invite.created', label || null, `#${inviteId}`);
    return c.json({ id: String(inviteId), token, expires_at: expires }, 201);
  });

  app.delete('/invites/:id', (c) => {
    requireAdmin(c);
    const r = db.run('DELETE FROM invites WHERE id = ? AND used_at IS NULL', param(c, 'id'));
    if (r.changes === 0) throw notFound();
    audit.record(c.get('user').username, 'invite.revoked', null, `#${param(c, 'id')}`);
    return c.body(null, 204);
  });

  app.get('/admin/users', (c) => {
    requireAdmin(c);
    return c.json(
      db.all(
        `SELECT id, username, author_name, author_email, is_admin, state, created_at,
           password_hash != '' AS has_password, peer_id IS NOT NULL AS remote
         FROM users ORDER BY id`,
      ),
    );
  });

  /**
   * An account made by the admin: no password, and a setup link for its first
   * device instead; with a first vault, which the link names.
   */
  app.post('/admin/users', async (c) => {
    requireAdmin(c);
    const admin = c.get('user');
    const b = await body(c, CreateUserBody);
    const link = db.tx(() => {
      if (db.get('SELECT 1 AS x FROM users WHERE username = ?', b.username)) throw conflict('username_taken');
      const { id: userId } = db.run(
        `INSERT INTO users (username, password_hash, author_name, author_email, is_admin, invited_by, created_at)
         VALUES (?, '', ?, ?, ?, ?, ?)`,
        b.username,
        b.author_name,
        b.author_email ?? `${b.username.toLowerCase()}@users.noreply.${config.publicHost}`,
        b.is_admin ? 1 : 0,
        admin.id,
        now(),
      );
      const vaultId = b.vault ? db.run('INSERT INTO vaults (user_id, name) VALUES (?, ?)', userId, b.vault).id : null;
      return createSetupLink(db, federation.url, { userId, vaultId, createdBy: admin.id });
    });
    const made = [b.is_admin ? 'an admin' : null, b.vault ? `first vault ${b.vault}` : null].filter(Boolean);
    audit.record(admin.username, 'account.created', b.username, made.join(', ') || null);
    return c.json(link, 201);
  });

  /** Change an account: author name and email, admin or not. Never the username, by which peers know it. */
  app.patch('/admin/users/:id', async (c) => {
    requireAdmin(c);
    const admin = c.get('user');
    const target = db.get<UserRow>('SELECT * FROM users WHERE id = ?', param(c, 'id'));
    if (!target || target.peer_id !== null) throw notFound();
    const b = await body(c, PatchUserBody);
    // The admin making the change stays one, so the service always keeps an admin.
    if (b.is_admin === false && target.id === admin.id) {
      throw conflict('cannot_demote_self', 'another admin can take your role');
    }
    const changed: string[] = [];
    if (b.author_name !== undefined && b.author_name !== target.author_name) {
      db.run('UPDATE users SET author_name = ? WHERE id = ?', b.author_name, target.id);
      changed.push(`name ${b.author_name}`);
    }
    if (b.author_email !== undefined && b.author_email !== target.author_email) {
      db.run('UPDATE users SET author_email = ? WHERE id = ?', b.author_email, target.id);
      changed.push(`email ${b.author_email}`);
    }
    if (b.is_admin !== undefined && (b.is_admin ? 1 : 0) !== target.is_admin) {
      db.run('UPDATE users SET is_admin = ? WHERE id = ?', b.is_admin ? 1 : 0, target.id);
      changed.push(b.is_admin ? 'made admin' : 'no longer admin');
    }
    if (changed.length > 0) audit.record(admin.username, 'account.changed', target.username, changed.join(', '));
    return c.json(userInfo(db.get<UserRow>('SELECT * FROM users WHERE id = ?', target.id)!));
  });

  /**
   * Delete an account: a disabled one of this service, never the admin's own.
   * Refused while anything would be left without it: a repo it alone owns,
   * shares it offered that are still open, folders from users of peers. It
   * takes the account's vaults, ownerships and the shares to it; the audit
   * log keeps its name.
   */
  app.delete('/admin/users/:id', (c) => {
    requireAdmin(c);
    const admin = c.get('user');
    const target = db.get<UserRow>('SELECT * FROM users WHERE id = ?', param(c, 'id'));
    if (!target || target.peer_id !== null) throw notFound();
    if (target.id === admin.id) throw conflict('cannot_delete_self');
    if (target.state !== 'disabled') throw conflict('account_active', 'disable the account first');
    const alone = db.get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM repo_owners o WHERE o.user_id = ?
       AND NOT EXISTS (SELECT 1 FROM repo_owners p WHERE p.repo_id = o.repo_id AND p.user_id != o.user_id)`,
      target.id,
    )!.n;
    if (alone > 0) {
      throw conflict(
        'only_owner',
        `the account is the only owner of ${alone} repo(s): add an owner or disconnect them`,
      );
    }
    const offered = db.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM shares WHERE created_by = ? AND state IN ('offered', 'active', 'broken')",
      target.id,
    )!.n;
    if (offered > 0) {
      throw conflict('open_shares', `the account shared ${offered} folder(s) still open: another owner stops them`);
    }
    const remote = db.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM remote_offers WHERE recipient_id = ? AND state IN ('offered', 'active')",
      target.id,
    )!.n;
    if (remote > 0) {
      throw conflict('remote_shares', `users of peers share ${remote} folder(s) with the account: they stop them`);
    }
    db.tx(() => {
      // Everything that names the account goes, or forgets who it was.
      db.run('DELETE FROM shares WHERE recipient_id = ? OR created_by = ?', target.id, target.id);
      db.run('DELETE FROM vaults WHERE user_id = ?', target.id);
      db.run('DELETE FROM repo_owners WHERE user_id = ?', target.id);
      db.run('UPDATE repo_owners SET added_by = NULL WHERE added_by = ?', target.id);
      db.run('DELETE FROM invites WHERE created_by = ?', target.id);
      db.run('UPDATE invites SET used_by = NULL WHERE used_by = ?', target.id);
      db.run('UPDATE users SET invited_by = NULL WHERE invited_by = ?', target.id);
      db.run('UPDATE peers SET created_by = NULL WHERE created_by = ?', target.id);
      db.run('DELETE FROM peer_invites WHERE created_by = ?', target.id);
      db.run('DELETE FROM users WHERE id = ?', target.id);
    });
    audit.record(admin.username, 'account.deleted', target.username);
    return c.body(null, 204);
  });

  /**
   * Another setup link for an account: one more device. With `reset`, the
   * account's login starts over: every session ends, here and at peers, the
   * password is cleared, and open setup links stop working.
   */
  app.post('/admin/users/:id/setup-links', async (c) => {
    requireAdmin(c);
    const admin = c.get('user');
    const target = db.get<UserRow>('SELECT * FROM users WHERE id = ?', param(c, 'id'));
    if (!target || target.peer_id !== null) throw notFound();
    const b = await optionalBody(c, SetupLinkBody);
    if (target.state !== 'active') throw conflict('account_disabled', 'enable the account first');
    if (b.reset && target.id === admin.id) throw conflict('cannot_reset_self', 'change your own password instead');
    const vaultId = b.vault_id ?? null;
    if (vaultId !== null && !db.get('SELECT 1 AS x FROM vaults WHERE id = ? AND user_id = ?', vaultId, target.id)) {
      throw notFound('vault_not_found');
    }
    const link = db.tx(() => {
      if (b.reset) {
        db.run("UPDATE users SET password_hash = '' WHERE id = ?", target.id);
        db.run('DELETE FROM sessions WHERE user_id = ?', target.id);
        db.run('DELETE FROM setup_codes WHERE user_id = ? AND used_at IS NULL', target.id);
      }
      return createSetupLink(db, federation.url, { userId: target.id, vaultId, createdBy: admin.id });
    });
    if (b.reset) await endSessionsAtPeers(federation, target.username);
    audit.record(
      admin.username,
      b.reset ? 'login.reset' : 'setup_link.created',
      target.username,
      link.vault ? `for the vault ${link.vault}` : null,
    );
    return c.json(link, 201);
  });

  /** Setup links without their codes, which exist only as hashes. */
  app.get('/admin/setup-links', (c) => {
    requireAdmin(c);
    return c.json(
      db.all(
        `SELECT s.id, u.username, v.name AS vault, b.username AS created_by, s.created_at, s.expires_at,
           s.used_at, s.used_device
         FROM setup_codes s JOIN users u ON u.id = s.user_id LEFT JOIN vaults v ON v.id = s.vault_id
         LEFT JOIN users b ON b.id = s.created_by ORDER BY s.id DESC`,
      ),
    );
  });

  app.delete('/admin/setup-links/:id', (c) => {
    requireAdmin(c);
    const link = db.get<{ username: string }>(
      'SELECT u.username FROM setup_codes s JOIN users u ON u.id = s.user_id WHERE s.id = ? AND s.used_at IS NULL',
      param(c, 'id'),
    );
    const r = db.run('DELETE FROM setup_codes WHERE id = ? AND used_at IS NULL', param(c, 'id'));
    if (r.changes === 0) throw notFound();
    audit.record(c.get('user').username, 'setup_link.revoked', link?.username ?? null);
    return c.body(null, 204);
  });

  app.post('/admin/users/:id/disable', async (c) => {
    requireAdmin(c);
    const userId = param(c, 'id');
    if (userId === c.get('user').id) throw conflict('cannot_disable_self');
    db.tx(() => {
      db.run("UPDATE users SET state = 'disabled' WHERE id = ?", userId);
      db.run('DELETE FROM sessions WHERE user_id = ?', userId);
    });
    // Their sessions at peers, for folders shared with them there, end too.
    const disabled = db.get<UserRow>('SELECT * FROM users WHERE id = ?', userId);
    if (disabled && disabled.peer_id === null) await endSessionsAtPeers(federation, disabled.username);
    if (disabled) audit.record(c.get('user').username, 'account.disabled', disabled.username);
    return c.body(null, 204);
  });

  app.post('/admin/users/:id/enable', (c) => {
    requireAdmin(c);
    const target = db.get<UserRow>('SELECT * FROM users WHERE id = ?', param(c, 'id'));
    db.run("UPDATE users SET state = 'active' WHERE id = ?", param(c, 'id'));
    if (target) audit.record(c.get('user').username, 'account.enabled', target.username);
    return c.body(null, 204);
  });

  /** Invites without their tokens, which exist only as hashes. */
  app.get('/admin/invites', (c) => {
    requireAdmin(c);
    return c.json(
      db.all(
        `SELECT i.id, i.label, c.username AS created_by, i.created_at, i.expires_at, u.username AS used_by, i.used_at
         FROM invites i JOIN users c ON c.id = i.created_by LEFT JOIN users u ON u.id = i.used_by
         ORDER BY i.id DESC`,
      ),
    );
  });

  app.get('/admin/sessions', (c) => {
    requireAdmin(c);
    return c.json(
      db
        .all<{ id: number; token_hash: string }>(
          `SELECT s.id, s.token_hash, u.username, s.device_name, s.client_version, s.created_at, s.last_used_at,
             s.expires_at
           FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.expires_at >= ? ORDER BY s.last_used_at DESC`,
          now(),
        )
        .map(({ token_hash, ...s }) => ({ ...s, current: token_hash === c.get('sessionHash') })),
    );
  });

  app.delete('/admin/sessions/:id', (c) => {
    requireAdmin(c);
    const ended = db.get<{ username: string; device_name: string }>(
      'SELECT u.username, s.device_name FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id = ?',
      param(c, 'id'),
    );
    if (db.run('DELETE FROM sessions WHERE id = ?', param(c, 'id')).changes === 0) throw notFound();
    audit.record(c.get('user').username, 'session.ended', ended?.username ?? null, ended?.device_name ?? null);
    return c.body(null, 204);
  });

  /**
   * How the service runs, for the admin page's Status: process and container
   * memory, connections, the last database snapshot, and each repo's health.
   */
  app.get('/admin/status', async (c) => {
    requireAdmin(c);
    const memory = process.memoryUsage();
    const repoRows = db.all<RepoRow>('SELECT * FROM repos ORDER BY id');
    return c.json({
      service: {
        name: federation.identity.name,
        url: federation.url,
        schema_version: db.get<{ user_version: number }>('PRAGMA user_version')!.user_version,
        node: process.version,
        started_at: new Date(Date.now() - process.uptime() * 1000).toISOString(),
        memory: {
          rss: memory.rss,
          heap_used: memory.heapUsed,
          heap_total: memory.heapTotal,
          container: await cgroupMemory(),
        },
        connections: runtime.connections?.() ?? null,
        snapshot: await snapshotInfo(config),
        autosave_hour: config.autosaveHour,
      },
      repos: await Promise.all(
        repoRows.map(async (r) => ({
          id: r.id,
          url: r.url,
          branch: r.branch,
          state: r.state,
          state_detail: r.state_detail,
          size_bytes: r.size_bytes,
          size_alert_step: r.size_alert_step,
          autosave: r.autosave,
          autosave_idle_minutes: r.autosave_idle_minutes,
          last_fetch_at: repos.lastFetchAt(r.id),
          autosave_failed_at: repos.autosaveFailedAt(r.id),
          unsaved: await repos.unsavedCount(r).catch(() => null),
        })),
      ),
    });
  });

  /** The audit log, newest first, 100 at a time: `?before=<id>` for older entries. */
  app.get('/admin/audit', (c) => {
    requireAdmin(c);
    const before = c.req.query('before');
    const parsed = before === undefined ? null : id.safeParse(before);
    if (parsed && !parsed.success) throw badRequest('before is an entry id');
    return c.json(audit.list(parsed ? parsed.data : null, 100));
  });

  // --- peers (federation) ------------------------------------------------------

  app.get('/admin/peers', (c) => {
    requireAdmin(c);
    return c.json(db.all<PeerRow>("SELECT * FROM peers ORDER BY state = 'ended', name").map((p) => peerInfo(db, p)));
  });

  app.post('/admin/peers/invites', (c) => {
    requireAdmin(c);
    const invite = createPeerInvite(federation, c.get('user').id);
    audit.record(c.get('user').username, 'peer.invite_created', null, `#${invite.id}`);
    return c.json(invite, 201);
  });

  app.post('/admin/peers', async (c) => {
    requireAdmin(c);
    const b = await body(c, RedeemPeerBody);
    const peer = await redeemPeerInvite(federation, c.get('user').id, b.url, b.code);
    audit.record(c.get('user').username, 'peer.added', peer.name, peer.url);
    return c.json(peer, 201);
  });

  app.delete('/admin/peers/:id', async (c) => {
    requireAdmin(c);
    const peer = db.get<PeerRow>('SELECT * FROM peers WHERE id = ?', param(c, 'id'));
    const ended = await endPeeringWith(federation, param(c, 'id'));
    if (peer?.state === 'active') {
      audit.record(
        c.get('user').username,
        'peer.ended',
        peer.name,
        ended.peer_told ? null : 'the peer could not be told',
      );
    }
    return c.json(ended);
  });

  /** An assertion for a peer: the plugin trades it there for a session of this user's (federation). */
  app.post('/peers/:id/assertion', (c) => {
    const user = c.get('user');
    if (user.peer_id !== null) throw forbidden('users of peers get assertions from their own service');
    return c.json(makeAssertion(federation, param(c, 'id'), user.username));
  });

  /** The users of every peer, for the share dialog. Not for a remote user: they share from home. */
  const directory = new Directory(federation);
  app.get('/peers/users', async (c) => {
    if (c.get('user').peer_id !== null) throw forbidden('users of peers share from their own service');
    return c.json(await directory.all());
  });

  /** Vaults, repos and shares, for the admin page. Never note content, never credentials. */
  app.get('/admin/overview', (c) => {
    requireAdmin(c);
    const vaults = db.all(
      `SELECT v.id, v.user_id, u.username, u.peer_id IS NOT NULL AS remote, v.name,
         (SELECT COUNT(*) FROM mounts m WHERE m.vault_id = v.id) AS mounts,
         (SELECT m.repo_id FROM mounts m WHERE m.vault_id = v.id AND m.kind = 'root') AS repo_id,
         (SELECT COUNT(*) FROM mounts m JOIN shares s ON s.id = m.share_id
           WHERE m.vault_id = v.id AND s.state IN ('active', 'broken')) AS shared_folders,
         (SELECT r.url FROM mounts m JOIN repos r ON r.id = m.repo_id WHERE m.vault_id = v.id AND m.kind = 'root') AS repo
       FROM vaults v JOIN users u ON u.id = v.user_id ORDER BY u.username, v.name`,
    );
    const repoRows = db.all<RepoRow>('SELECT * FROM repos ORDER BY id').map((r) => {
      const { public_key: _, ...info } = repos.info(r);
      return info;
    });
    const shares = db.all(
      `SELECT s.id, r.url AS repo, s.path, o.username AS shared_by, u.username AS recipient, s.mode, s.state,
         s.created_at, s.accepted_at, s.revoked_at
       FROM shares s JOIN repos r ON r.id = s.repo_id JOIN users o ON o.id = s.created_by
       JOIN users u ON u.id = s.recipient_id ORDER BY s.id DESC`,
    );
    return c.json({ vaults, repos: repoRows, shares });
  });

  // --- vaults and repos of other users, from the admin page ---------------------

  /** A vault of one of this service's own users, for the admin. */
  const userVault = (vaultId: number) => {
    const v = db.get<VaultRow & { username: string; peer_id: number | null }>(
      'SELECT v.*, u.username, u.peer_id FROM vaults v JOIN users u ON u.id = v.user_id WHERE v.id = ?',
      vaultId,
    );
    if (!v || v.peer_id !== null) throw notFound();
    return v;
  };

  app.post('/admin/users/:id/vaults', async (c) => {
    requireAdmin(c);
    const target = db.get<UserRow>('SELECT * FROM users WHERE id = ?', param(c, 'id'));
    if (!target || target.peer_id !== null) throw notFound();
    const { name } = await body(c, NameBody);
    if (db.get('SELECT 1 AS x FROM vaults WHERE user_id = ? AND name = ?', target.id, name)) {
      throw conflict('vault_exists');
    }
    const { id: vaultId } = db.run('INSERT INTO vaults (user_id, name) VALUES (?, ?)', target.id, name);
    audit.record(c.get('user').username, 'vault.created', name, `for ${target.username}`);
    return c.json({ id: vaultId, name, mounts: [] } satisfies VaultInfo, 201);
  });

  app.patch('/admin/vaults/:id', async (c) => {
    requireAdmin(c);
    const vault = userVault(param(c, 'id'));
    const { name } = await body(c, NameBody);
    if (db.get('SELECT 1 AS x FROM vaults WHERE user_id = ? AND name = ? AND id != ?', vault.user_id, name, vault.id)) {
      throw conflict('vault_exists');
    }
    db.run('UPDATE vaults SET name = ? WHERE id = ?', name, vault.id);
    audit.record(c.get('user').username, 'vault.renamed', name, `was ${vault.name}, of ${vault.username}`);
    return c.body(null, 204);
  });

  /** Only an empty vault: one with a repo or shared folders is the user's to delete, from a device. */
  app.delete('/admin/vaults/:id', (c) => {
    requireAdmin(c);
    const vault = userVault(param(c, 'id'));
    if (db.get('SELECT 1 AS x FROM mounts WHERE vault_id = ?', vault.id)) {
      throw conflict('vault_in_use', 'the vault has a repo or shared folders');
    }
    db.run('DELETE FROM vaults WHERE id = ?', vault.id);
    audit.record(c.get('user').username, 'vault.deleted', vault.name, `of ${vault.username}`);
    return c.body(null, 204);
  });

  /**
   * Set or clear a user's vault repo. The repo must be one the admin owns,
   * and the vault's user becomes an owner of it, as the root of a vault
   * needs; the admin may leave the repo afterwards.
   */
  app.put('/admin/vaults/:id/root', async (c) => {
    requireAdmin(c);
    const admin = c.get('user');
    const vault = userVault(param(c, 'id'));
    const { repo_id } = await body(c, RootBody);
    if (repo_id === null) {
      db.run("DELETE FROM mounts WHERE vault_id = ? AND kind = 'root'", vault.id);
      audit.record(admin.username, 'vault.repo_set', vault.name, `of ${vault.username}: no repo`);
      return c.body(null, 204);
    }
    const repo = ownedRepo(repo_id, admin.id);
    const newOwner = !isOwner(repo.id, vault.user_id);
    await setRoot(vault, repo, { addedBy: admin.id });
    if (newOwner) audit.record(admin.username, 'repo.owner_added', repo.url, vault.username);
    audit.record(admin.username, 'vault.repo_set', vault.name, `of ${vault.username}: ${repo.url}`);
    return c.body(null, 204);
  });

  // --- vaults ----------------------------------------------------------------

  app.post('/vaults', async (c) => {
    const { name } = await body(c, NameBody);
    const userId = c.get('user').id;
    if (db.get('SELECT 1 AS x FROM vaults WHERE user_id = ? AND name = ?', userId, name))
      throw conflict('vault_exists');
    const { id: vaultId } = db.run('INSERT INTO vaults (user_id, name) VALUES (?, ?)', userId, name);
    audit.record(c.get('user').username, 'vault.created', name);
    return c.json({ id: vaultId, name, mounts: [] } satisfies VaultInfo, 201);
  });

  app.patch('/vaults/:id', async (c) => {
    const vault = ownVault(param(c, 'id'), c.get('user').id);
    const { name } = await body(c, NameBody);
    db.run('UPDATE vaults SET name = ? WHERE id = ?', name, vault.id);
    audit.record(c.get('user').username, 'vault.renamed', name, `was ${vault.name}`);
    return c.json({ id: vault.id, name, mounts: mountsOf(vault.id) } satisfies VaultInfo);
  });

  app.delete('/vaults/:id', (c) => {
    const vault = ownVault(param(c, 'id'), c.get('user').id);
    db.run('DELETE FROM vaults WHERE id = ?', vault.id);
    audit.record(c.get('user').username, 'vault.deleted', vault.name);
    return c.body(null, 204);
  });

  /**
   * Make a repo a vault's root mount, and with `owner`, its user an owner of
   * the repo first. Refused while a share mount of the vault is named like a
   * top-level folder of the repo.
   */
  async function setRoot(vault: VaultRow, repo: RepoRow, owner?: { addedBy: number }): Promise<void> {
    const folders = await topLevelFolders(repo);
    const clash = shareMountNames(vault.id).find((n) => folders.has(n.toLowerCase()));
    if (clash) throw conflict('name_clash', `the repo has a top-level folder named like the mount ${clash}`);
    db.tx(() => {
      if (owner) {
        db.run(
          'INSERT OR IGNORE INTO repo_owners (repo_id, user_id, added_by) VALUES (?, ?, ?)',
          repo.id,
          vault.user_id,
          owner.addedBy,
        );
      }
      db.run("DELETE FROM mounts WHERE vault_id = ? AND kind = 'root'", vault.id);
      db.run("INSERT INTO mounts (vault_id, kind, repo_id) VALUES (?, 'root', ?)", vault.id, repo.id);
    });
  }

  app.put('/vaults/:id/root', async (c) => {
    const user = c.get('user');
    const vault = ownVault(param(c, 'id'), user.id);
    const { repo_id } = await body(c, RootBody);
    if (repo_id === null) {
      db.run("DELETE FROM mounts WHERE vault_id = ? AND kind = 'root'", vault.id);
      audit.record(user.username, 'vault.repo_set', vault.name, 'no repo');
      return c.json({ id: vault.id, name: vault.name, mounts: mountsOf(vault.id) } satisfies VaultInfo);
    }
    const repo = ownedRepo(repo_id, user.id);
    await setRoot(vault, repo);
    audit.record(user.username, 'vault.repo_set', vault.name, repo.url);
    return c.json({ id: vault.id, name: vault.name, mounts: mountsOf(vault.id) } satisfies VaultInfo);
  });

  // --- repos -----------------------------------------------------------------

  /**
   * Refuse a repo URL whose host is a private address, as far as the URL
   * itself says; verify checks what the name resolves to as well.
   */
  async function checkHost(authKind: 'ssh' | 'https' | 'none', url: string) {
    const host = repoHost(url, authKind);
    const problem = host && (await privateHostProblem(host, allowedHosts(config.privateGitHosts), null));
    if (problem) throw new HttpError(400, 'private_host', problem);
  }

  async function credential(authKind: 'ssh' | 'https' | 'none', url: string, b: { username?: string; token?: string }) {
    if (authKind === 'none') {
      if (!config.allowLocalRemotes) throw badRequest('auth_kind none is only for local test remotes');
      return { secret: null, publicKey: null };
    }
    if (authKind === 'ssh') {
      if (!parseSshTarget(url)) throw badRequest('an SSH repo needs an ssh:// or user@host:path URL');
      const key = await generateDeployKey(`vault-colab@${config.publicHost}`);
      return { secret: encryptSecret(config.masterKey, key.privateKey), publicKey: key.publicKey };
    }
    if (!url.startsWith('https://')) throw badRequest('an HTTPS repo needs an https:// URL');
    if (!b.username || !b.token) throw badRequest('an HTTPS repo needs username and token');
    return {
      secret: encryptSecret(config.masterKey, JSON.stringify({ username: b.username, token: b.token })),
      publicKey: null,
    };
  }

  app.post('/repos', async (c) => {
    const user = c.get('user');
    const b = await body(c, RepoBody);
    await checkHost(b.auth_kind, b.url);
    const cred = await credential(b.auth_kind, b.url, b);
    const repoId = db.tx(() => {
      const { id: newId } = db.run(
        'INSERT INTO repos (url, branch, auth_kind, secret_enc, public_key, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        b.url,
        b.branch,
        b.auth_kind,
        cred.secret,
        cred.publicKey,
        now(),
      );
      db.run('INSERT INTO repo_owners (repo_id, user_id, added_by) VALUES (?, ?, ?)', newId, user.id, user.id);
      return newId;
    });
    audit.record(user.username, 'repo.connected', b.url, `branch ${b.branch}, ${b.auth_kind}`);
    return c.json(repos.info(repos.row(repoId)!), 201);
  });

  app.post('/repos/:id/verify', async (c) => {
    const row = ownedRepo(param(c, 'id'), c.get('user').id);
    const b = await optionalBody(c, VerifyBody);
    const verified = await repos.verify(row, b.accept_history === true);
    audit.record(
      c.get('user').username,
      'repo.verified',
      row.url,
      [verified.state, b.accept_history ? 'a different history taken' : null].filter(Boolean).join(', '),
    );
    return c.json(repos.info(verified));
  });

  app.patch('/repos/:id', async (c) => {
    const row = ownedRepo(param(c, 'id'), c.get('user').id);
    const b = await body(c, PatchRepoBody);
    if (b.size_alert_step) db.run('UPDATE repos SET size_alert_step = ? WHERE id = ?', b.size_alert_step, row.id);
    if (b.autosave) db.run('UPDATE repos SET autosave = ? WHERE id = ?', b.autosave, row.id);
    if (b.ignore !== undefined) {
      const problems = ignoreProblems(b.ignore);
      if (problems.length > 0) throw badRequest(problems.join('; '));
      db.run('UPDATE repos SET ignore = ? WHERE id = ?', b.ignore.trim(), row.id);
    }
    if (b.autosave_idle_minutes) {
      db.run('UPDATE repos SET autosave_idle_minutes = ? WHERE id = ?', b.autosave_idle_minutes, row.id);
    }
    const url = b.url ?? row.url;
    const moved = b.url !== undefined || b.branch !== undefined;
    if (b.url !== undefined && row.auth_kind === 'ssh' && !parseSshTarget(url)) {
      throw badRequest('an SSH repo needs an ssh:// or user@host:path URL');
    }
    // A repo without a credential takes local paths, another repo's clone
    // included: only where local remotes are allowed now, never in production.
    if (b.url !== undefined && row.auth_kind === 'none' && !config.allowLocalRemotes) {
      throw badRequest('auth_kind none is only for local test remotes');
    }
    if (b.url !== undefined && row.auth_kind === 'https' && !url.startsWith('https://')) {
      throw badRequest('an HTTPS repo needs an https:// URL');
    }
    // The token goes to whatever host the URL names. Any owner can change the
    // URL, so a token another owner pasted never follows it to a new host.
    if (b.url !== undefined && row.auth_kind === 'https' && origin(url) !== origin(row.url) && b.token === undefined) {
      throw badRequest('a repo on another host needs its username and token again');
    }
    if (b.url !== undefined) await checkHost(row.auth_kind, url);
    // A moved SSH repo keeps its deploy key: the owner adds the same key on the new host.
    const newCred =
      row.auth_kind !== 'none' && (b.rotate_key === true || b.username !== undefined || b.token !== undefined);
    if (moved || newCred) {
      const cred = newCred
        ? await credential(row.auth_kind, url, b)
        : { secret: row.secret_enc, publicKey: row.public_key };
      db.run(
        "UPDATE repos SET url = ?, branch = ?, secret_enc = ?, public_key = ?, host_key = NULL, state = 'unverified' WHERE id = ?",
        url,
        b.branch ?? row.branch,
        cred.secret,
        cred.publicKey,
        row.id,
      );
      // The clone stays: it holds the working copy, which verify carries over
      // into the fresh clone (design doc: "Repo moves to another host"). Until
      // then the repo is unverified, and nothing reads or pushes through it.
      repos.forgetFetch(row.id);
    }
    const changed = [
      b.url !== undefined && b.url !== row.url ? `URL, was ${row.url}` : null,
      b.branch !== undefined && b.branch !== row.branch ? `branch ${b.branch}` : null,
      b.rotate_key ? 'new deploy key' : null,
      b.token !== undefined ? 'new token' : null,
      b.size_alert_step ? 'size alert step' : null,
      b.autosave || b.autosave_idle_minutes ? 'saves by itself' : null,
      b.ignore !== undefined ? 'ignore list' : null,
    ].filter(Boolean);
    if (changed.length > 0) audit.record(c.get('user').username, 'repo.changed', url, changed.join(', '));
    return c.json(repos.info(repos.row(row.id)!));
  });

  app.delete('/repos/:id', async (c) => {
    const row = ownedRepo(param(c, 'id'), c.get('user').id);
    // Deleting the repo would take its shares and their mounts with it, and a
    // recipient's folder would quietly become part of their own vault. Stopping
    // the shares first gives recipients the usual clean-up at their next sync.
    const open = db.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM shares WHERE repo_id = ? AND state IN ('offered', 'active', 'broken')",
      row.id,
    )!.n;
    if (open > 0) throw conflict('repo_shared', `stop sharing its ${open} shared folder(s) first`);
    // The clone holds what is synced but not saved: disconnecting would lose it.
    const unsaved = await repos.unsavedCount(row);
    if (unsaved > 0) throw conflict('unsaved_changes', `save first: ${unsaved} file(s) are synced but not saved`);
    db.run('DELETE FROM repos WHERE id = ?', row.id);
    await repos.removeClone(row.id);
    audit.record(c.get('user').username, 'repo.disconnected', row.url);
    return c.body(null, 204);
  });

  app.post('/repos/:id/owners', async (c) => {
    const user = c.get('user');
    const row = ownedRepo(param(c, 'id'), user.id);
    const b = await body(c, OwnerBody);
    const other = userByName(b.username);
    if (!other) throw notFound('user_not_found');
    db.run(
      'INSERT OR IGNORE INTO repo_owners (repo_id, user_id, added_by) VALUES (?, ?, ?)',
      row.id,
      other.id,
      user.id,
    );
    audit.record(user.username, 'repo.owner_added', row.url, other.username);
    return c.json(repos.info(row));
  });

  app.delete('/repos/:id/owners/:username', (c) => {
    const row = ownedRepo(param(c, 'id'), c.get('user').id);
    const other = db.get<UserRow>('SELECT * FROM users WHERE username = ?', c.req.param('username'));
    if (!other || !isOwner(row.id, other.id)) throw notFound();
    const count = db.get<{ n: number }>('SELECT COUNT(*) AS n FROM repo_owners WHERE repo_id = ?', row.id)!.n;
    if (count <= 1) throw conflict('last_owner', 'the last owner cannot be removed');
    db.tx(() => {
      db.run('DELETE FROM repo_owners WHERE repo_id = ? AND user_id = ?', row.id, other.id);
      db.run(
        "DELETE FROM mounts WHERE kind = 'root' AND repo_id = ? AND vault_id IN (SELECT id FROM vaults WHERE user_id = ?)",
        row.id,
        other.id,
      );
    });
    audit.record(c.get('user').username, 'repo.owner_removed', row.url, other.username);
    return c.json(repos.info(row));
  });

  // --- shares ----------------------------------------------------------------

  app.post('/shares', async (c) => {
    const user = c.get('user');
    const b = await body(c, ShareBody);
    const row = ownedRepo(b.repo_id, user.id);
    const path = normalizeFolderPath(b.path);
    if (path === '') throw badRequest("a repo's root cannot be shared");
    // `name@server`: a user of a peer service (federation), made a remote user here.
    const address = parseAddress(b.recipient);
    const recipient = address ? (await remoteRecipient(federation, directory, address)).user : userByName(b.recipient);
    if (!recipient) throw notFound('user_not_found');
    if (recipient.id === user.id) throw badRequest('cannot share with yourself');
    const { repo, head } = await repos.fresh(row);
    if (!head || (await repo.listTree(head, path)).length === 0) throw notFound('folder_not_found');
    const open = db.all<ShareRow>("SELECT * FROM shares WHERE repo_id = ? AND state IN ('offered', 'active')", row.id);
    const nested = open.find((s) => s.path !== path && (s.path.startsWith(path) || path.startsWith(s.path)));
    if (nested) throw conflict('nested_share', `overlaps the shared folder ${nested.path}`);
    if (open.some((s) => s.path === path && s.recipient_id === recipient.id)) throw conflict('already_shared');
    const { id: shareId } = db.run(
      "INSERT INTO shares (repo_id, path, created_by, recipient_id, mode, state, created_at) VALUES (?, ?, ?, ?, ?, 'offered', ?)",
      row.id,
      path,
      user.id,
      recipient.id,
      b.mode,
      now(),
    );
    if (recipient.peer_id !== null) {
      // Her service lists the offer; without that she would never learn of it.
      try {
        await sendOffer(federation, shareFor(shareId)!, user.username);
      } catch (e) {
        db.run('DELETE FROM shares WHERE id = ?', shareId);
        throw e;
      }
    }
    audit.record(user.username, 'share.offered', `${row.url}: ${path}`, `to ${recipient.username}, ${b.mode}`);
    const info: OwnedShareInfo = {
      id: shareId,
      repo_id: row.id,
      path,
      recipient: recipient.username,
      mode: b.mode,
      state: 'offered',
    };
    return c.json(info, 201);
  });

  const shareFor = (shareId: number) => db.get<ShareRow>('SELECT * FROM shares WHERE id = ?', shareId);

  /** A share in the audit log: its repo and folder, and to whom. */
  const shareTarget = (share: ShareRow) => {
    const repo = repos.row(share.repo_id)?.url ?? `repo ${share.repo_id}`;
    const to = db.get<{ username: string }>('SELECT username FROM users WHERE id = ?', share.recipient_id)?.username;
    return `${repo}: ${share.path}, to ${to}`;
  };

  app.patch('/shares/:id', async (c) => {
    const share = shareFor(param(c, 'id'));
    if (!share || !isOwner(share.repo_id, c.get('user').id)) throw notFound();
    const { mode } = await body(c, PatchShareBody);
    db.run('UPDATE shares SET mode = ? WHERE id = ?', mode, share.id);
    await sendOfferChange(federation, share.id);
    audit.record(c.get('user').username, 'share.changed', shareTarget(share), mode);
    return c.body(null, 204);
  });

  app.delete('/shares/:id', async (c) => {
    const userId = c.get('user').id;
    const share = shareFor(param(c, 'id'));
    if (!share || (share.recipient_id !== userId && !isOwner(share.repo_id, userId))) throw notFound();
    db.run("UPDATE shares SET state = 'revoked', revoked_at = ? WHERE id = ?", now(), share.id);
    endIdleRemoteSessions(db, share.recipient_id);
    await sendOfferChange(federation, share.id);
    if (share.state !== 'revoked') {
      const left = share.recipient_id === userId;
      audit.record(c.get('user').username, left ? 'share.left' : 'share.stopped', shareTarget(share));
    }
    return c.body(null, 204);
  });

  app.post('/shares/:id/mounts', async (c) => {
    const user = c.get('user');
    const share = shareFor(param(c, 'id'));
    if (!share || share.recipient_id !== user.id || !['offered', 'active'].includes(share.state)) throw notFound();
    const b = await body(c, MountBody);
    const vault = ownVault(b.vault_id, user.id);
    // Several vaults may mount one share, but one vault only once: two folders
    // of the same files would sync against each other.
    if (db.get('SELECT 1 AS x FROM mounts WHERE vault_id = ? AND share_id = ?', vault.id, share.id)) {
      throw conflict('already_mounted', 'this folder is already in that vault');
    }
    const name = mountName(b.name);
    await checkMountName(vault.id, name);
    const { id: mountId } = db.tx(() => {
      db.run(
        "UPDATE shares SET state = 'active', accepted_at = COALESCE(accepted_at, ?) WHERE id = ?",
        now(),
        share.id,
      );
      return db.run(
        "INSERT INTO mounts (vault_id, kind, share_id, name) VALUES (?, 'share', ?, ?)",
        vault.id,
        share.id,
        name,
      );
    });
    audit.record(user.username, 'share.added', shareTarget(share), `into ${vault.name} as ${name}`);
    return c.json(
      mountsOf(vault.id).find((m) => m.id === mountId),
      201,
    );
  });

  // --- shares from peers (federation) ----------------------------------------------

  /** Add a share from a peer's user to a vault: the owning service mounts it for her there. */
  app.post('/offers/:id/mounts', async (c) => {
    const user = c.get('user');
    const { offer, peer } = ownOffer(db, param(c, 'id'), user.id);
    if (offer.state === 'revoked') throw notFound();
    const b = await body(c, MountBody);
    const vault = ownVault(b.vault_id, user.id);
    if (db.get('SELECT 1 AS x FROM mounts WHERE vault_id = ? AND offer_id = ?', vault.id, offer.id)) {
      throw conflict('already_mounted', 'this folder is already in that vault');
    }
    const name = mountName(b.name);
    await checkMountName(vault.id, name);
    const remote = await acceptOffer(federation, offer, peer, user.username);
    const { id: mountId } = db.run(
      "INSERT INTO mounts (vault_id, kind, offer_id, remote_mount_id, name) VALUES (?, 'remote', ?, ?, ?)",
      vault.id,
      offer.id,
      remote.mount_id,
      name,
    );
    audit.record(
      user.username,
      'share.added',
      `${offer.shared_by}: ${offer.folder_name}`,
      `into ${vault.name} as ${name}`,
    );
    return c.json(
      mountsOf(vault.id).find((m) => m.id === mountId),
      201,
    );
  });

  /** Leave a share from a peer's user: every vault's mount of it goes at the next sync. */
  app.delete('/offers/:id', async (c) => {
    const user = c.get('user');
    const { offer, peer } = ownOffer(db, param(c, 'id'), user.id);
    const ownerTold = await leaveOffer(federation, offer, peer, user.username);
    audit.record(user.username, 'share.left', `${offer.shared_by}: ${offer.folder_name}`);
    return c.json({ owner_told: ownerTold });
  });

  // --- mounts ----------------------------------------------------------------

  /**
   * A share mount's folder name: one segment, and not a dot-folder. A mount
   * named `.obsidian` would drop the shared notes into the config folder and
   * stop the root mount from syncing it; `.trash` and the like are no better.
   */
  function mountName(raw: string): string {
    const name = normalizeRelPath(raw.trim());
    if (name.includes('/')) throw badRequest('a mount name is a single folder name');
    if (name.startsWith('.')) throw badRequest('a mount name cannot start with "."');
    return name;
  }

  /** A new mount's folder must not be another mount's, nor a top-level folder of the vault's repo. */
  async function checkMountName(vaultId: number, name: string): Promise<void> {
    if (shareMountNames(vaultId).some((n) => n.toLowerCase() === name.toLowerCase())) throw conflict('name_clash');
    const root = rootRepoOfVault(vaultId);
    if (root && (await topLevelFolders(root)).has(name.toLowerCase())) {
      throw conflict('name_clash', `the vault already has a top-level folder ${name}`);
    }
  }

  const ownMount = (mountId: number, userId: number) => {
    const m = db.get<MountRow & { user_id: number }>(
      'SELECT m.*, v.user_id FROM mounts m JOIN vaults v ON v.id = m.vault_id WHERE m.id = ?',
      mountId,
    );
    if (!m || m.user_id !== userId) throw notFound();
    return m;
  };

  app.patch('/mounts/:id', async (c) => {
    const m = ownMount(param(c, 'id'), c.get('user').id);
    if (m.kind === 'root') throw badRequest('only share mounts have a name');
    const name = mountName((await body(c, NameBody)).name);
    const others = shareMountNames(m.vault_id).filter((n) => n !== m.name);
    if (others.some((n) => n.toLowerCase() === name.toLowerCase())) throw conflict('name_clash');
    const root = rootRepoOfVault(m.vault_id);
    if (root && (await topLevelFolders(root)).has(name.toLowerCase())) throw conflict('name_clash');
    db.run('UPDATE mounts SET name = ? WHERE id = ?', name, m.id);
    return c.body(null, 204);
  });

  app.delete('/mounts/:id', (c) => {
    const m = ownMount(param(c, 'id'), c.get('user').id);
    db.run('DELETE FROM mounts WHERE id = ?', m.id);
    return c.body(null, 204);
  });

  interface Resolved {
    repo: RepoRow;
    prefix: string;
    mode: ShareMode;
    /** Root mounts: top-level folders that belong to share mounts, lower case. */
    excluded: Set<string>;
    /** Share mounts: the share, whose folder must exist. */
    share: ShareRow | null;
  }

  /** Design doc: Access rules, steps 1 to 3. */
  function resolveMount(mountId: number, userId: number): Resolved {
    const m = ownMount(mountId, userId);
    // A share from a peer (federation) lives on the peer: this service serves nothing of it.
    if (m.kind === 'remote') throw notFound();
    if (m.kind === 'root') {
      const repo = repos.row(m.repo_id!);
      if (!repo || !isOwner(repo.id, userId)) throw notFound();
      const excluded = new Set(shareMountNames(m.vault_id).map((n) => n.toLowerCase()));
      return { repo, prefix: '', mode: 'rw', excluded, share: null };
    }
    const share = shareFor(m.share_id!)!;
    // A broken share still resolves: mountTree decides whether it has recovered.
    if (share.recipient_id !== userId || (share.state !== 'active' && share.state !== 'broken')) {
      throw new HttpError(410, 'mount_gone', `the share is ${share.state}`);
    }
    return { repo: repos.row(share.repo_id)!, prefix: share.path, mode: share.mode, excluded: new Set(), share };
  }

  /**
   * Design doc: "Owner renames or moves a shared folder". A share whose folder
   * is missing at the head is broken, and recovers when the folder is back.
   * The folder never vanishes from a recipient's own commits (would_empty_share),
   * so an empty prefix always means the owner's side moved or deleted it.
   */
  function setShareHealth(share: ShareRow, present: boolean): void {
    if (!present && share.state === 'active') db.run("UPDATE shares SET state = 'broken' WHERE id = ?", share.id);
    if (present && share.state === 'broken') db.run("UPDATE shares SET state = 'active' WHERE id = ?", share.id);
  }

  /** Re-check every accepted share of a repo after its head moved. */
  async function refreshShares(row: RepoRow): Promise<void> {
    const shares = db.all<ShareRow>("SELECT * FROM shares WHERE repo_id = ? AND state IN ('active', 'broken')", row.id);
    if (shares.length === 0) return;
    const { repo, head } = await repos.fresh(row);
    for (const s of shares) setShareHealth(s, head !== null && (await repo.listTree(head, s.path)).length > 0);
  }

  const isExcluded = (r: Resolved, mountPath: string) => {
    const top = topLevelFolder(mountPath);
    return top !== null && r.excluded.has(top.toLowerCase());
  };

  /**
   * Blob shas in a mount's subtree at a head, for the blob check (Access
   * rules, step 5). A tree read fills it, so the blob reads of a sync that
   * follow cost one ls-tree per head, not one per file. Least recently used
   * entries go first.
   */
  const subtreeCache = new Map<string, Set<string>>();
  const subtreeKey = (r: Resolved, head: string) =>
    `${r.repo.id}:${head}:${r.prefix}:${[...r.excluded].sort().join('/')}`;

  async function mountTree(r: Resolved) {
    const { repo, head, unsaved: changed } = await repos.fresh(r.repo);
    const unsaved = changed
      .map((ch) => toMountPath(r.prefix, ch.path))
      .filter((p): p is string => p !== null && !isExcluded(r, p));
    const files = head
      ? (await repo.listTree(head, r.prefix))
          .map((e) => ({ path: toMountPath(r.prefix, e.path)!, sha: e.sha, size: e.size }))
          .filter((f) => !isExcluded(r, f.path))
      : [];
    if (r.share) {
      setShareHealth(r.share, files.length > 0);
      // Never hand a recipient an empty tree for a missing folder: their sync
      // would read it as "everything was deleted" and empty their copy.
      if (files.length === 0) {
        throw conflict('share_broken', "the shared folder is missing from the owner's repo; the share is paused");
      }
    }
    if (!head) return { repo, head, files, unsaved };
    subtreeCache.set(subtreeKey(r, head), new Set(files.map((f) => f.sha)));
    if (subtreeCache.size > 200) subtreeCache.delete(subtreeCache.keys().next().value!);
    return { repo, head, files, unsaved };
  }

  /** Selects the repo paths in a mount, and of those only `paths` (mount paths) when given. */
  const inMount = (r: Resolved, paths?: readonly string[]) => {
    const wanted = paths ? new Set(paths) : null;
    return (path: string) => {
      const p = toMountPath(r.prefix, path);
      return p !== null && !isExcluded(r, p) && (wanted === null || wanted.has(p));
    };
  };

  /** Unsaved renames with both paths in the mount, Git finding them by content: new mount path to old. */
  async function mountRenames(r: Resolved): Promise<Map<string, string>> {
    const { repo, head } = await repos.fresh(r.repo);
    if (!head) return new Map();
    const pairs = new Map<string, string>();
    const keep = inMount(r);
    for (const [to, from] of await repo.renames(await repo.parentOf(head), head)) {
      if (keep(to) && keep(from)) pairs.set(toMountPath(r.prefix, to)!, toMountPath(r.prefix, from)!);
    }
    return pairs;
  }

  /** Mount paths with the other half of each rename among them: a rename is saved or reverted whole. */
  async function withRenames(r: Resolved, paths: readonly string[]): Promise<string[]> {
    const all = new Set(paths);
    for (const [to, from] of await mountRenames(r)) {
      if (all.has(to) || all.has(from)) {
        all.add(to);
        all.add(from);
      }
    }
    return [...all];
  }

  /** The working copy's unsaved changes in a mount, with repo paths. */
  async function unsavedOfMount(r: Resolved) {
    const { unsaved } = await repos.fresh(r.repo);
    return unsaved.filter((ch) => inMount(r)(ch.path));
  }

  /** The blob shas a mount may read at its current head, from the cache when it has them. */
  async function mountShas(r: Resolved) {
    const { repo, head } = await repos.fresh(r.repo);
    const key = head ? subtreeKey(r, head) : null;
    const cached = key ? subtreeCache.get(key) : undefined;
    if (key && cached) {
      subtreeCache.delete(key);
      subtreeCache.set(key, cached);
      return { repo, shas: cached };
    }
    const tree = await mountTree(r);
    return { repo: tree.repo, shas: new Set(tree.files.map((f) => f.sha)) };
  }

  app.get('/mounts/:id/tree', async (c) => {
    const r = resolveMount(param(c, 'id'), c.get('user').id);
    const { head, files, unsaved } = await mountTree(r);
    // The owner's sync notices too, e.g. after a push from another Git client.
    if (!r.share) await refreshShares(r.repo);
    const ignore = mountIgnore(r.repo.ignore, r.prefix);
    return c.json({ head, files, unsaved, ignore } satisfies TreeResponse);
  });

  // What automatic sync checks between syncs: each mount's working copy and its unsaved count.
  app.get('/vaults/:id/heads', async (c) => {
    const user = c.get('user');
    const vault = ownVault(param(c, 'id'), user.id);
    const mounts: HeadsResponse['mounts'] = [];
    for (const m of db.all<MountRow>('SELECT * FROM mounts WHERE vault_id = ? ORDER BY id', vault.id)) {
      let r: Resolved;
      try {
        r = resolveMount(m.id, user.id);
      } catch {
        continue; // gone: the next sync of the mount finds out and cleans up
      }
      try {
        const { head, unsaved } = await repos.fresh(r.repo);
        const count = unsaved.filter((ch) => {
          const p = toMountPath(r.prefix, ch.path);
          return p !== null && !isExcluded(r, p);
        }).length;
        mounts.push({ id: m.id, head, unsaved: count });
      } catch {
        mounts.push({ id: m.id, head: null, unsaved: 0 });
      }
    }
    return c.json({ mounts } satisfies HeadsResponse);
  });

  // Design doc: Save. The mount's unsaved changes, as one commit on the branch.
  app.post('/mounts/:id/save', async (c) => {
    const user = c.get('user');
    const r = resolveMount(param(c, 'id'), user.id);
    if (r.mode !== 'rw') throw forbidden('the share is read-only');
    if (r.share && r.share.state !== 'active') {
      throw conflict('share_broken', "the shared folder is missing from the owner's repo; the share is paused");
    }
    const b = await optionalBody(c, SaveBody);
    const paths = b.paths && (await withRenames(r, b.paths));
    const result = await repos.save(r.repo, inMount(r, paths), user, b.message);
    await refreshShares(r.repo);
    return c.json(result satisfies SaveResponse);
  });

  // What a save of the mount would commit, and who changed each file.
  app.get('/mounts/:id/unsaved', async (c) => {
    const r = resolveMount(param(c, 'id'), c.get('user').id);
    const { head } = await repos.fresh(r.repo);
    const changers = repos.changers(r.repo.id);
    const listed = (await unsavedOfMount(r)).map(
      (ch): UnsavedFile => ({
        path: toMountPath(r.prefix, ch.path)!,
        change: ch.oldSha === null ? 'added' : ch.newSha === null ? 'deleted' : 'changed',
        old_sha: ch.oldSha,
        new_sha: ch.newSha,
        changed_by: changers.get(ch.path) ?? [],
      }),
    );
    // A rename is one entry: the delete of the old path folds into the add of the new one.
    const renames = await mountRenames(r);
    const byPath = new Map(listed.map((f) => [f.path, f]));
    const folded = new Set<string>();
    for (const [to, from] of renames) {
      const [added, deleted] = [byPath.get(to), byPath.get(from)];
      if (added?.change !== 'added' || deleted?.change !== 'deleted') continue;
      const names = new Set<string>();
      const changedBy = [...added.changed_by, ...deleted.changed_by].filter(
        (c) => !names.has(c.username) && names.add(c.username),
      );
      byPath.set(to, { ...added, change: 'renamed', old_path: from, old_sha: deleted.old_sha, changed_by: changedBy });
      folded.add(from);
    }
    const files = [...byPath.values()]
      .filter((f) => !folded.has(f.path))
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    return c.json({ head, files } satisfies UnsavedResponse);
  });

  // Put unsaved files back as they are on the branch, for every device. Whoever may save them may.
  app.post('/mounts/:id/revert', async (c) => {
    const r = resolveMount(param(c, 'id'), c.get('user').id);
    if (r.mode !== 'rw') throw forbidden('the share is read-only');
    if (r.share && r.share.state !== 'active') {
      throw conflict('share_broken', "the shared folder is missing from the owner's repo; the share is paused");
    }
    const b = await body(c, RevertBody);
    const result = await repos.revert(r.repo, inMount(r, await withRenames(r, b.paths)));
    await refreshShares(r.repo);
    return c.json(result satisfies RevertResponse);
  });

  app.get('/mounts/:id/blob/:sha', async (c) => {
    const r = resolveMount(param(c, 'id'), c.get('user').id);
    const sha = c.req.param('sha');
    if (!/^[0-9a-f]{40}$/.test(sha)) throw notFound();
    const { repo, shas } = await mountShas(r);
    // Also the branch's version of an unsaved file, for its diff.
    if (!shas.has(sha) && !(await unsavedOfMount(r)).some((ch) => ch.oldSha === sha)) {
      throw notFound('blob_not_in_mount');
    }
    const content = await repo.readBlob(sha);
    return c.body(new Uint8Array(content), 200, { 'content-type': 'application/octet-stream' });
  });

  // A device's changes go into the working copy (design doc: Syncing against
  // it). /commit is the name plugins before the working copy use.
  const applyChanges = async (c: Context<Env>) => {
    const user = c.get('user');
    const r = resolveMount(param(c, 'id'), user.id);
    if (r.mode !== 'rw') throw forbidden('the share is read-only');
    const b = await body(c, CommitBody);

    let total = 0;
    const decode = (b64: string, path: string) => {
      const buf = Buffer.from(b64, 'base64');
      if (buf.length > config.maxFileBytes) {
        throw new HttpError(413, 'file_too_large', `${path} is larger than ${mib(config.maxFileBytes)}`);
      }
      total += buf.length;
      return new Uint8Array(buf);
    };
    const toRepo = (mountPath: string) => {
      const p = normalizeRelPath(mountPath);
      if (isExcluded(r, p)) throw badRequest(`${p} belongs to a share mount`);
      return toRepoPath(r.prefix, p);
    };
    const changes: CheckedChange[] = b.changes.map((ch: ChangeOp): CheckedChange => {
      if (ch.op === 'create') return { op: 'create', path: toRepo(ch.path), content: decode(ch.content, ch.path) };
      if (ch.op === 'update') {
        return { op: 'update', path: toRepo(ch.path), sha: ch.sha, content: decode(ch.content, ch.path) };
      }
      if (ch.op === 'delete') return { op: 'delete', path: toRepo(ch.path), sha: ch.sha };
      const rename: CheckedChange = {
        op: 'rename',
        fromPath: toRepo(ch.from_path),
        path: toRepo(ch.path),
        sha: ch.sha,
      };
      if (ch.content !== undefined) rename.content = decode(ch.content, ch.path);
      return rename;
    });
    // The repo's ignore list: changes to those paths never reach the working
    // copy, from anyone. A device that knows the list does not send them.
    const ignored = ignoreMatcher(r.repo.ignore);
    const taken = changes.filter((ch) => !ignored(ch.path));
    if (taken.length === 0) return c.json({ head: (await repos.fresh(r.repo)).head });
    changes.splice(0, changes.length, ...taken);
    // A file larger than the per-request budget travels alone (design doc: Commit request).
    if (total > LIMITS.maxCommitBytes && changes.length > 1) throw new HttpError(413, 'commit_too_large');
    const touched = changes.flatMap((ch) => (ch.op === 'rename' ? [ch.fromPath, ch.path] : [ch.path]));
    if (new Set(touched).size !== touched.length) throw badRequest('a path appears twice in one commit');

    // Access rules, step 6: no two paths that differ only in case.
    const { files } = await mountTree(r);
    const result = new Set(files.map((f) => toRepoPath(r.prefix, f.path)));
    for (const ch of changes) {
      if (ch.op === 'delete') result.delete(ch.path);
      else if (ch.op === 'rename') {
        result.delete(ch.fromPath);
        result.add(ch.path);
      } else result.add(ch.path);
    }
    const collisions = caseCollisions(result);
    if (collisions.length > 0) {
      throw conflict('case_collision', 'paths differ only in letter case', {
        paths: collisions.flat().map((p) => toMountPath(r.prefix, p)),
      });
    }
    // Git has no empty folders: a recipient deleting the last file would make
    // the shared folder disappear for everyone, which reads as a broken share.
    if (r.share && result.size === 0) {
      throw conflict(
        'would_empty_share',
        'the last file of a shared folder cannot be deleted; restore one, or leave the share',
      );
    }

    try {
      const head = await repos.stage(r.repo, changes, user.id);
      await refreshShares(r.repo);
      return c.json({ head });
    } catch (e) {
      if (e instanceof ConflictError) {
        throw conflict('conflict', 'files changed on the remote', {
          paths: e.paths.map((p) => toMountPath(r.prefix, p) ?? p),
        });
      }
      throw e;
    }
  };
  app.post('/mounts/:id/changes', commitBody, applyChanges);
  app.post('/mounts/:id/commit', commitBody, applyChanges);

  // --- live documents (design doc: Live co-editing) ----------------------------

  const isMarkdown = (path: string) => path.toLowerCase().endsWith('.md');

  /** The repo path a mount path stands for, when the mount reaches it as a live note; else null. */
  const livePath = (r: Resolved, mountPath: string): string | null => {
    if (r.share && r.share.state !== 'active') return null;
    if (!isMarkdown(mountPath) || isExcluded(r, mountPath)) return null;
    return toRepoPath(r.prefix, mountPath);
  };

  app.post('/mounts/:id/live', async (c) => {
    const user = c.get('user');
    const mountId = param(c, 'id');
    const r = resolveMount(mountId, user.id);
    const b = await body(c, LiveBody);
    const mountPath = normalizeRelPath(b.path);
    if (r.share && r.share.state !== 'active') {
      throw conflict('share_broken', "the shared folder is missing from the owner's repo; the share is paused");
    }
    if (!isMarkdown(mountPath)) throw badRequest('only Markdown notes are live');
    const path = livePath(r, mountPath);
    if (path === null) throw badRequest(`${mountPath} belongs to a share mount`);
    if (ignoreMatcher(r.repo.ignore)(path)) throw conflict('ignored', `${mountPath} is on the repo's ignore list`);
    const id = liveDocumentId(config.masterKey, r.repo.id, path);
    db.tx(() => {
      db.run('INSERT OR IGNORE INTO live_documents (id, repo_id, path) VALUES (?, ?, ?)', id, r.repo.id, path);
      db.run(
        'INSERT OR REPLACE INTO live_grants (user_id, document_id, mount_id, issued_at) VALUES (?, ?, ?, ?)',
        user.id,
        id,
        mountId,
        now(),
      );
    });
    return c.json({ id, mode: r.mode } satisfies LiveResponse);
  });

  /**
   * Access over the WebSocket, step 2: the document must have been issued to
   * this user, through a mount that still reaches the file under the access
   * rules now. Read-write wins when several mounts reach it.
   */
  const liveAccess = (userId: number, documentId: string): LiveGrant | null => {
    const doc = db.get<{ repo_id: number; path: string }>(
      'SELECT repo_id, path FROM live_documents WHERE id = ?',
      documentId,
    );
    if (!doc) return null;
    const grants = db.all<{ mount_id: number }>(
      'SELECT mount_id FROM live_grants WHERE user_id = ? AND document_id = ?',
      userId,
      documentId,
    );
    let mode: ShareMode | null = null;
    for (const { mount_id } of grants) {
      let r: Resolved;
      try {
        r = resolveMount(mount_id, userId);
      } catch {
        continue;
      }
      if (r.repo.id !== doc.repo_id) continue;
      const mountPath = toMountPath(r.prefix, doc.path);
      if (mountPath === null || livePath(r, mountPath) !== doc.path) continue;
      if (r.mode === 'rw') return { repoId: doc.repo_id, path: doc.path, mode: 'rw' };
      mode = r.mode;
    }
    return mode ? { repoId: doc.repo_id, path: doc.path, mode } : null;
  };

  const utf8 = new TextDecoder('utf-8', { fatal: true });

  /** Live co-editing's way into Git: the access check above, reading a file, committing one. */
  const live: LiveBackend = {
    access: liveAccess,

    onHeadChange: (listener) => repos.onHeadChange(listener),

    onAccessChange: (listener) => void accessListeners.add(listener),

    locate(documentId) {
      const doc = db.get<{ repo_id: number; path: string }>(
        'SELECT repo_id, path FROM live_documents WHERE id = ?',
        documentId,
      );
      return doc ? { repoId: doc.repo_id, path: doc.path } : null;
    },

    username: (userId) => db.get<UserRow>('SELECT * FROM users WHERE id = ?', userId)?.username ?? null,

    async refresh(repoId) {
      const row = repos.row(repoId);
      if (row) await repos.fresh(row);
    },

    async load(repoId, path) {
      const row = repos.row(repoId);
      if (!row) throw notFound();
      const { repo, head } = await repos.fresh(row);
      const entry = head ? (await repo.entriesAt(head, [path])).get(path) : undefined;
      if (!entry) return { text: '', sha: null };
      // A note that is not UTF-8 is not live; its connection fails to load.
      return { text: utf8.decode(await repo.readBlob(entry.sha)), sha: entry.sha };
    },

    async commit(repoId, path, base, text, typed) {
      const row = repos.row(repoId);
      if (!row) throw notFound();
      const content = new TextEncoder().encode(text);
      if (content.byteLength > config.maxFileBytes) {
        throw new HttpError(413, 'file_too_large', `${path} is larger than ${mib(config.maxFileBytes)}`);
      }
      // Into the working copy; the save that commits it names whoever typed most.
      await repos.stage(
        row,
        [base ? { op: 'update', path, sha: base, content } : { op: 'create', path, content }],
        typed,
        // A note new to the repo goes out at once: the others' devices lack the file, not just its latest text.
        { live: base !== null },
      );
      await refreshShares(row);
      return gitBlobSha(content);
    },
  };

  return { app, repos, live, runtime };
}

/** What PATCH /me changed of the author, for the audit log. */
function authorChange(b: { author_name?: string | undefined; author_email?: string | undefined }): string {
  return [b.author_name ? `name ${b.author_name}` : null, b.author_email ? `email ${b.author_email}` : null]
    .filter(Boolean)
    .join(', ');
}

/** Scheme, host and port of a URL; the URL itself when it does not parse. */
function origin(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return url;
  }
}

const mib = (bytes: number) => `${Math.round((bytes / 1024 ** 2) * 10) / 10} MiB`;

/** Verified against when the username is unknown; never matches. */
const DUMMY_HASH = '$argon2id$v=19$m=19456,t=2,p=1$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

/** Create the first admin when the database has no users (design doc: Accounts). */
export async function bootstrapAdmin(db: Db, config: Config): Promise<void> {
  const n = db.get<{ n: number }>('SELECT COUNT(*) AS n FROM users')!.n;
  if (n > 0 || !config.adminPassword) return;
  db.run(
    'INSERT INTO users (username, password_hash, author_name, author_email, is_admin, created_at) VALUES (?, ?, ?, ?, 1, ?)',
    'admin',
    await hashPassword(config.adminPassword),
    'Admin',
    `admin@users.noreply.${config.publicHost}`,
    now(),
  );
}
