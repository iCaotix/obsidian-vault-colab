import { LIMITS, type UserInfo } from '@vault-collab/shared';
import type { Context, MiddlewareHandler } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { z } from 'zod';
import type { Autosave } from '../autosave.ts';
import type { Config } from '../config.ts';
import type { Db } from '../db.ts';
import type { GitignoreRules } from '../domain/gitignore.ts';
import type { Mounts } from '../domain/mounts.ts';
import { badRequest, forbidden, HttpError, notFound } from '../errors.ts';
import type { Directory } from '../federation/directory.ts';
import type { Federation } from '../federation/peering.ts';
import type { Slots } from '../ratelimit.ts';
import type { RepoManager } from '../repos.ts';
import type { Snapshots } from '../snapshots.ts';
import type { Connections } from '../status.ts';
import type { AuditLog } from '../store/audit.ts';
import type { UserRow } from '../store/rows.ts';
import type { Uploads } from '../uploads.ts';
import { id } from './schemas.ts';

/** A request after the session check. */
export type Env = { Variables: { user: UserRow; sessionHash: string } };

/** The parts of the service that route modules use. */
export interface Deps {
  db: Db;
  config: Config;
  repos: RepoManager;
  mounts: Mounts;
  gitignore: GitignoreRules;
  autosave: Autosave;
  /** Raw bytes from devices, before the changes that identify them. */
  uploads: Uploads;
  audit: AuditLog;
  federation: Federation;
  directory: Directory;
  /** The encrypted files of web pages (docs/design/web-pages.md). */
  snapshots: Snapshots;
  /**
   * Downloads in progress, for all clients together (docs/design/security.md,
   * File transfers). The key is `user:<id>`, or `address:<address>` for a web page.
   */
  downloads: Slots<string>;
  /** Login attempts (docs/design/security.md, Rate limits). */
  rate: { byAddress(c: Context): void; byName(username: string): void };
  /** For the status page. Null where the live server and the event server do not run. */
  connections: (() => Connections | null) | null;
}

/** 400 when the body is not JSON or does not agree with the schema. */
export async function body<T extends z.ZodType>(c: Context, schema: T): Promise<z.infer<T>> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    throw badRequest('the body is not JSON');
  }
  return parse(schema, raw);
}

/** For endpoints that accept a request without a body. */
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

export const query = <T extends z.ZodType>(c: Context, schema: T): z.infer<T> => parse(schema, c.req.query());

function parse<T extends z.ZodType>(schema: T, raw: unknown): z.infer<T> {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw badRequest(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
  return parsed.data;
}

/** All other values give 404, the same as an id that does not exist. */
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

export const adminOnly: MiddlewareHandler<Env> = async (c, next) => {
  if (c.get('user').is_admin !== 1) throw forbidden('only for admins');
  await next();
};

/** The limit for all request bodies, without those of isLargeBody. */
export const MAX_BODY_BYTES = 64 * 1024;
/** Space for the JSON of a commit around its base64: the changes with their paths, shas and keys. */
const COMMIT_JSON_ROOM = 1024 * 1024;

/**
 * This does not increase with the maximum file size, because a device uploads a
 * larger file first as raw bytes. It is also sufficient for the longest list of
 * paths of a save or a revert (mountPaths in schemas.ts), with 1 KiB for each path.
 */
export const MAX_COMMIT_BODY_BYTES = Math.ceil(LIMITS.maxCommitBytes / 3) * 4 + COMMIT_JSON_ROOM;

/** Rejects a larger body with 413 before it reads the remaining part. */
export const limitBody = (maxSize: number): MiddlewareHandler =>
  bodyLimit({
    maxSize,
    onError: () => {
      throw new HttpError(413, 'body_too_large', `the request body is larger than ${maxSize} bytes`);
    },
  });

/**
 * The service has each body in memory more than one time while it parses and
 * stores it. Without this limit, some large bodies together use more than the
 * memory of the container. One user gets only a part of it. Thus their large
 * changes do not block the other users.
 */
const COMMIT_BYTES_AT_ONCE = { user: MAX_COMMIT_BODY_BYTES, all: 2 * MAX_COMMIT_BODY_BYTES };

/** If there is no space for a body with the bodies in progress, the answer is 429. The plugin then tries again. */
export function commitBodyLimit(): MiddlewareHandler<Env> {
  const limit = limitBody(MAX_COMMIT_BODY_BYTES);
  let underWay = 0;
  const byUser = new Map<number, number>();
  return async (c, next) => {
    // Without a length, the body can have the maximum size. A save can have no body.
    const declared = Number(c.req.header('content-length') ?? (c.req.raw.body ? Number.NaN : 0));
    const bytes = Number.isNaN(declared) ? MAX_COMMIT_BODY_BYTES : Math.min(declared, MAX_COMMIT_BODY_BYTES);
    const user = c.get('user').id;
    const mine = byUser.get(user) ?? 0;
    if (mine + bytes > COMMIT_BYTES_AT_ONCE.user || underWay + bytes > COMMIT_BYTES_AT_ONCE.all) {
      throw new HttpError(429, 'rate_limited', 'too many concurrent large changes', { retry_after: 3 });
    }
    underWay += bytes;
    byUser.set(user, mine + bytes);
    try {
      return await limit(c, next);
    } finally {
      underWay -= bytes;
      const left = byUser.get(user)! - bytes;
      if (left > 0) byUser.set(user, left);
      else byUser.delete(user);
    }
  };
}

/** Requests that write into the working copy, or a save. */
export const isCommit = (c: Context) =>
  c.req.method === 'POST' && /^\/mounts\/[^/]+\/(changes|save|revert|restore|undo)$/.test(c.req.path);
export const isBlobUpload = (c: Context) =>
  c.req.method === 'POST' &&
  (/^\/mounts\/[^/]+\/blobs\/[^/]+$/.test(c.req.path) || /^\/snapshots\/[^/]+\/data$/.test(c.req.path));
/**
 * Requests with file content or a long list of paths in the body. A commit has
 * its own limit. The service counts the bytes of an upload while it streams them
 * to the disk (uploads.ts, snapshots.ts).
 */
export const isLargeBody = (c: Context) =>
  isBlobUpload(c) || isCommit(c) || /^\/mounts\/[^/]+\/ignored$/.test(c.req.path);

/** For a message: 12.5 MiB. */
export const mib = (bytes: number) => `${Math.round((bytes / 1024 ** 2) * 10) / 10} MiB`;
