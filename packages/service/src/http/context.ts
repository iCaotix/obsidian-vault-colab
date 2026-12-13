import { LIMITS, type UserInfo } from '@vault-colab/shared';
import type { Context, MiddlewareHandler } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { z } from 'zod';
import type { Autosave } from '../autosave.ts';
import type { Config } from '../config.ts';
import type { Db } from '../db.ts';
import type { Mounts } from '../domain/mounts.ts';
import { badRequest, forbidden, HttpError, notFound } from '../errors.ts';
import type { Directory } from '../federation/directory.ts';
import type { Federation } from '../federation/peering.ts';
import type { RepoManager } from '../repos.ts';
import type { Connections } from '../status.ts';
import type { AuditLog } from '../store/audit.ts';
import type { UserRow } from '../store/rows.ts';
import type { Uploads } from '../uploads.ts';
import { id } from './schemas.ts';

// The objects that all the route modules get: the context of the request, the
// parts of the service, and small functions that change a request into valid
// values.

/** A request after the session check: its user, and the hash of the session. */
export type Env = { Variables: { user: UserRow; sessionHash: string } };

/** The parts of the service that route modules use. app.ts makes them one time. */
export interface Deps {
  db: Db;
  config: Config;
  repos: RepoManager;
  mounts: Mounts;
  autosave: Autosave;
  /** Files that devices upload as raw bytes, before the changes that identify them. */
  uploads: Uploads;
  audit: AuditLog;
  federation: Federation;
  directory: Directory;
  /** Login attempts (design doc: Trust boundaries, rate limits): for each client address, and for each username. */
  rate: { byAddress(c: Context): void; byName(username: string): void };
  /** The connections of the live server and the event server, for the status page. Null where they do not run. */
  connections: (() => Connections | null) | null;
}

/** A valid JSON body. 400 when it is not JSON or does not agree with the schema. */
export async function body<T extends z.ZodType>(c: Context, schema: T): Promise<z.infer<T>> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    throw badRequest('the body is not JSON');
  }
  return parse(schema, raw);
}

/** The same as body(), for endpoints that accept a request without a body. */
export async function optionalBody<T extends z.ZodType>(c: Context, schema: T): Promise<z.infer<T>> {
  const text = await c.req.text();
  if (text.trim() === '') return schema.parse({});
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw badRequest('the body is not JSON');
  }
  return parse(schema, raw);
}

/** The query of the URL, with the same checks as a body. */
export const query = <T extends z.ZodType>(c: Context, schema: T): z.infer<T> => parse(schema, c.req.query());

function parse<T extends z.ZodType>(schema: T, raw: unknown): z.infer<T> {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw badRequest(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
  return parsed.data;
}

/** A numeric id from the path. All other values give 404, the same as an id that does not exist. */
export function param(c: Context, name: string): number {
  const parsed = id.safeParse(c.req.param(name));
  if (!parsed.success) throw notFound();
  return parsed.data;
}

export const userInfo = (u: UserRow): UserInfo => ({
  id: u.id,
  username: u.username,
  author_name: u.author_name,
  author_email: u.author_email,
  is_admin: u.is_admin === 1,
});

/** Only for the admin: all the routes below /admin, and the invites. */
export const adminOnly: MiddlewareHandler<Env> = async (c, next) => {
  if (c.get('user').is_admin !== 1) throw forbidden('only for admins');
  await next();
};

/** The limit for all request bodies, without those of a commit. The largest correct body has some KB. */
export const MAX_BODY_BYTES = 64 * 1024;
/** Space for the JSON of a commit around its base64: 50 changes with their paths, shas and keys. */
const COMMIT_JSON_ROOM = 1024 * 1024;

/**
 * The largest commit body: the limit for each request as base64, and space for
 * the JSON around it. A larger file is uploaded first as raw bytes, for all
 * maximum file sizes. Thus this value does not increase with the maximum file
 * size.
 */
export const MAX_COMMIT_BODY_BYTES = Math.ceil(LIMITS.maxCommitBytes / 3) * 4 + COMMIT_JSON_ROOM;

/** Rejects a larger body with 413 before it reads the remaining part (hono/body-limit). */
export const limitBody = (maxSize: number): MiddlewareHandler =>
  bodyLimit({
    maxSize,
    onError: () => {
      throw new HttpError(413, 'body_too_large', `the request body is larger than ${maxSize} bytes`);
    },
  });

/**
 * The limit on concurrent commit bodies, in bytes. This is two of the largest,
 * or thousands of usual ones. The service has each body in memory more than one
 * time while it parses and stores it. Ten large bodies used more than the 256
 * MiB of the container.
 */
const MAX_COMMIT_BYTES_AT_ONCE = 2 * MAX_COMMIT_BODY_BYTES;

/**
 * The limit for the body of a commit, after the session check. If there is no
 * space for it with the bodies in progress, the answer is 429. The plugin then
 * waits and tries again.
 */
export function commitBodyLimit(): MiddlewareHandler {
  const limit = limitBody(MAX_COMMIT_BODY_BYTES);
  let underWay = 0;
  return async (c, next) => {
    const declared = Number(c.req.header('content-length') ?? Number.NaN);
    // Without a length, the body can have the maximum size.
    const bytes = Number.isNaN(declared) ? MAX_COMMIT_BODY_BYTES : Math.min(declared, MAX_COMMIT_BODY_BYTES);
    if (underWay + bytes > MAX_COMMIT_BYTES_AT_ONCE) {
      throw new HttpError(429, 'rate_limited', 'too many concurrent large changes', { retry_after: 3 });
    }
    underWay += bytes;
    try {
      return await limit(c, next);
    } finally {
      underWay -= bytes;
    }
  };
}

/** Requests that write: into the working copy, or a save. */
export const isCommit = (c: Context) =>
  c.req.method === 'POST' && /^\/mounts\/[^/]+\/(changes|save|revert)$/.test(c.req.path);
/** A piece of an upload. */
export const isBlobUpload = (c: Context) =>
  c.req.method === 'POST' && /^\/mounts\/[^/]+\/blobs\/[^/]+$/.test(c.req.path);
/**
 * Requests with file content in the body: a commit, which has its own limit,
 * and an upload. The service counts the bytes of an upload while it streams
 * them to the disk (uploads.ts).
 */
export const isUpload = (c: Context) =>
  isBlobUpload(c) || (c.req.method === 'POST' && /^\/mounts\/[^/]+\/changes$/.test(c.req.path));

/** A size for a message: 12.5 MiB. */
export const mib = (bytes: number) => `${Math.round((bytes / 1024 ** 2) * 10) / 10} MiB`;
