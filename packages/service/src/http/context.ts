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

// What every route module gets: the request's context, the service's parts,
// and the small helpers that turn a request into checked values.

/** A request after the session check: its user, and the session's hash. */
export type Env = { Variables: { user: UserRow; sessionHash: string } };

/** The service's parts, built once in app.ts, that route modules work with. */
export interface Deps {
  db: Db;
  config: Config;
  repos: RepoManager;
  mounts: Mounts;
  autosave: Autosave;
  /** Files devices upload raw, before the changes that name them. */
  uploads: Uploads;
  audit: AuditLog;
  federation: Federation;
  directory: Directory;
  /** Login attempts (design doc: Trust boundaries, rate limits): per client address, and per username. */
  rate: { byAddress(c: Context): void; byName(username: string): void };
  /** The live and event servers' connections, for the status page; null where they do not run. */
  connections: (() => Connections | null) | null;
}

/** A JSON body, checked; 400 when it is not JSON or not what the schema says. */
export async function body<T extends z.ZodType>(c: Context, schema: T): Promise<z.infer<T>> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    throw badRequest('body is not JSON');
  }
  return parse(schema, raw);
}

/** Like body(), for endpoints whose body may be left out entirely. */
export async function optionalBody<T extends z.ZodType>(c: Context, schema: T): Promise<z.infer<T>> {
  const text = await c.req.text();
  if (text.trim() === '') return schema.parse({});
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw badRequest('body is not JSON');
  }
  return parse(schema, raw);
}

/** The URL's query, checked like a body. */
export const query = <T extends z.ZodType>(c: Context, schema: T): z.infer<T> => parse(schema, c.req.query());

function parse<T extends z.ZodType>(schema: T, raw: unknown): z.infer<T> {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw badRequest(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
  return parsed.data;
}

/** A numeric id from the path; 404 for anything else, as for an id that does not exist. */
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

/** For the admin only: everything under /admin, and the invites. */
export const adminOnly: MiddlewareHandler<Env> = async (c, next) => {
  if (c.get('user').is_admin !== 1) throw forbidden('admins only');
  await next();
};

/** Every request body except a commit's; the largest legitimate one is a few KB. */
export const MAX_BODY_BYTES = 64 * 1024;
/** Room for a commit's JSON around its base64: 50 changes with their paths, shas and keys. */
const COMMIT_JSON_ROOM = 1024 * 1024;

/**
 * The largest commit body: the per-request budget as base64, plus room for
 * the JSON around it. A larger file is uploaded raw first, whatever the
 * maximum file size, so this does not grow with it.
 */
export const MAX_COMMIT_BODY_BYTES = Math.ceil(LIMITS.maxCommitBytes / 3) * 4 + COMMIT_JSON_ROOM;

/** Refuses a larger body with 413 before reading the rest of it (hono/body-limit). */
export const limitBody = (maxSize: number): MiddlewareHandler =>
  bodyLimit({
    maxSize,
    onError: () => {
      throw new HttpError(413, 'body_too_large', `the request body is larger than ${maxSize} bytes`);
    },
  });

/**
 * Commit bodies under way at once, in bytes: two of the largest, or thousands
 * of ordinary ones. The service holds each a few times over while it parses
 * and stores it, and ten large ones took more than the container's 256 MiB.
 */
const MAX_COMMIT_BYTES_AT_ONCE = 2 * MAX_COMMIT_BODY_BYTES;

/**
 * The limit a commit's body gets, after the session check. One that does not
 * fit beside those under way is answered 429, which the plugin waits out.
 */
export function commitBodyLimit(): MiddlewareHandler {
  const limit = limitBody(MAX_COMMIT_BODY_BYTES);
  let underWay = 0;
  return async (c, next) => {
    const declared = Number(c.req.header('content-length') ?? Number.NaN);
    // Without a length it may be as large as any.
    const bytes = Number.isNaN(declared) ? MAX_COMMIT_BODY_BYTES : Math.min(declared, MAX_COMMIT_BODY_BYTES);
    if (underWay + bytes > MAX_COMMIT_BYTES_AT_ONCE) {
      throw new HttpError(429, 'rate_limited', 'too many large changes at once', { retry_after: 3 });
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
/** An upload, or a piece of one. */
export const isBlobUpload = (c: Context) =>
  c.req.method === 'POST' && /^\/mounts\/[^/]+\/blobs(\/[^/]+)?$/.test(c.req.path);
/**
 * Requests whose body carries file content: a commit, whose limit is its
 * own, and an upload, which is counted as it streams to disk (uploads.ts).
 */
export const isUpload = (c: Context) =>
  isBlobUpload(c) || (c.req.method === 'POST' && /^\/mounts\/[^/]+\/changes$/.test(c.req.path));

/** A size for a message: 12.5 MiB. */
export const mib = (bytes: number) => `${Math.round((bytes / 1024 ** 2) * 10) / 10} MiB`;
