import { createHash } from 'node:crypto';
import type { MiddlewareHandler } from 'hono';
import type { Db } from '../db.ts';
import { HttpError } from '../errors.ts';
import type { UserRow } from '../session.ts';
import { type ServiceIdentity, signBytes, verifyBytes } from './identity.ts';

// Federation (design doc: Federation between services): requests between
// services at /federation/v1/…, signed with the sender's Ed25519 key over
// method, path and query, a timestamp and the body's SHA-256. A small scheme
// of our own rather than RFC 9421. A signature proves which peer sent the
// request and that nothing in it changed; the timestamp bounds how long a
// captured request stays good. Over plain HTTP a request can be replayed
// within that window, so what peers send each other is idempotent.

export const PEER_HEADER = 'vault-colab-peer';
export const CREATED_HEADER = 'vault-colab-created';
export const SIGNATURE_HEADER = 'vault-colab-signature';

/** How far a request's timestamp may be from this service's clock, either way. */
export const MAX_SKEW_SECONDS = 300;

/** How long a request to a peer may take before it counts as unreachable. */
const PEER_TIMEOUT_MS = 15_000;

export interface PeerRow {
  id: number;
  name: string;
  url: string;
  public_key: string;
  state: 'active' | 'ended';
  created_by: number | null;
  created_at: string;
  ended_at: string | null;
}

/** What is signed: `method \n path-and-query \n created \n sha256(body) hex`. */
export function signingInput(method: string, pathAndQuery: string, created: number, body: Uint8Array): Uint8Array {
  const digest = createHash('sha256').update(body).digest('hex');
  return new TextEncoder().encode(`${method.toUpperCase()}\n${pathAndQuery}\n${created}\n${digest}`);
}

/** The headers that sign one request as this service's. */
export function signRequest(
  identity: ServiceIdentity,
  method: string,
  pathAndQuery: string,
  body: Uint8Array,
  created = Math.floor(Date.now() / 1000),
): Record<string, string> {
  return {
    [PEER_HEADER]: identity.name,
    [CREATED_HEADER]: String(created),
    [SIGNATURE_HEADER]: signBytes(identity, signingInput(method, pathAndQuery, created, body)),
  };
}

const refused = (code: string, message: string) => new HttpError(401, code, message);

/**
 * Checks a request against the stored key of the peer it names, and answers
 * that peer. Refuses an unknown or ended peer, a timestamp more than
 * MAX_SKEW_SECONDS away, and a signature that does not verify.
 */
export function verifyRequest(
  db: Db,
  req: { method: string; pathAndQuery: string; header: (name: string) => string | undefined; body: Uint8Array },
  nowSeconds = Math.floor(Date.now() / 1000),
): PeerRow {
  const name = req.header(PEER_HEADER);
  const createdText = req.header(CREATED_HEADER);
  const signature = req.header(SIGNATURE_HEADER);
  if (!name || !createdText || !signature) throw refused('unsigned', 'the request is not signed by a peer');
  const peer = db.get<PeerRow>(
    "SELECT * FROM peers WHERE name = ? COLLATE NOCASE AND state = 'active'",
    name.toLowerCase(),
  );
  if (!peer) throw refused('unknown_peer', `no active peering with ${name}`);
  if (!/^\d{1,12}$/.test(createdText)) throw refused('bad_signature', 'the request time is not a number');
  const created = Number(createdText);
  if (Math.abs(nowSeconds - created) > MAX_SKEW_SECONDS) {
    throw refused('stale_request', `the request time is more than ${MAX_SKEW_SECONDS} s from this service's clock`);
  }
  if (!verifyBytes(peer.public_key, signingInput(req.method, req.pathAndQuery, created, req.body), signature)) {
    throw refused('bad_signature', `the signature is not ${peer.name}'s`);
  }
  return peer;
}

/**
 * Middleware for the signed part of /federation/v1/: sets `peer`. Routes
 * registered before it, such as `about`, stay unsigned.
 */
export function requirePeer(db: Db): MiddlewareHandler<{ Variables: { peer: PeerRow } }> {
  return async (c, next) => {
    const url = new URL(c.req.url);
    // Hono caches the body, so the route can still read it as JSON.
    const body = new Uint8Array(await c.req.arrayBuffer());
    const peer = verifyRequest(db, {
      method: c.req.method,
      pathAndQuery: url.pathname + url.search,
      header: (name) => c.req.header(name),
      body,
    });
    c.set('peer', peer);
    await next();
  };
}

/**
 * The remote user a peer's request names: `jenny` from jennys-server is the
 * row `jenny@jennys-server` of that peer, and never a local user or another
 * peer's. Undefined when there is none.
 */
export function peerUser(db: Db, peer: PeerRow, username: string): UserRow | undefined {
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{1,38}$/.test(username)) return undefined;
  return db.get<UserRow>(
    "SELECT * FROM users WHERE username = ? AND peer_id = ? AND state = 'active'",
    `${username}@${peer.name}`,
    peer.id,
  );
}

/**
 * Sends a signed request to a peer and answers its JSON. A peer that cannot
 * be reached, or answers an error, becomes a 502 whose `peer_status` and
 * `peer_error` say what the peer answered.
 */
export async function fetchPeer<T = unknown>(
  identity: ServiceIdentity,
  peer: Pick<PeerRow, 'name' | 'url'>,
  method: string,
  path: string,
  json?: unknown,
): Promise<T> {
  const body = json === undefined ? new Uint8Array() : new TextEncoder().encode(JSON.stringify(json));
  const headers: Record<string, string> = signRequest(identity, method, path, body);
  if (json !== undefined) headers['content-type'] = 'application/json';
  let res: Response;
  try {
    res = await fetch(new URL(path, peer.url), {
      method,
      headers,
      body: json === undefined ? undefined : body,
      redirect: 'error',
      signal: AbortSignal.timeout(PEER_TIMEOUT_MS),
    });
  } catch (err) {
    const why = err instanceof Error ? (err.cause instanceof Error ? err.cause.message : err.message) : String(err);
    throw new HttpError(502, 'peer_unreachable', `${peer.name} could not be reached: ${why}`.slice(0, 500));
  }
  const text = await res.text();
  let parsed: unknown;
  try {
    parsed = text ? JSON.parse(text) : undefined;
  } catch {
    parsed = undefined;
  }
  if (!res.ok) {
    const error = (parsed as { error?: unknown } | undefined)?.error;
    const message = (parsed as { message?: unknown } | undefined)?.message;
    throw new HttpError(
      502,
      'peer_error',
      `${peer.name} answered ${res.status}${typeof message === 'string' ? `: ${message}` : ''}`.slice(0, 500),
      { peer_status: res.status, peer_error: typeof error === 'string' ? error : null },
    );
  }
  return parsed as T;
}
