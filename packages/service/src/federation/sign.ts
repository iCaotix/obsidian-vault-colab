import { createHash } from 'node:crypto';
import type { FederationAbout } from '@vault-colab/shared';
import type { Context, MiddlewareHandler } from 'hono';
import type { Db } from '../db.ts';
import { HttpError } from '../errors.ts';
import type { UserRow } from '../session.ts';
import { SERVER_NAME, type ServiceIdentity, signBytes, verifyBytes } from './identity.ts';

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

/** A request as the signature check sees it. */
export interface SignedRequest {
  method: string;
  pathAndQuery: string;
  header: (name: string) => string | undefined;
  body: Uint8Array;
}

/**
 * Checks a request's signature against `publicKey` and answers the peer name
 * it carries. Refuses a request without the headers, a timestamp more than
 * MAX_SKEW_SECONDS away, and a signature that does not verify.
 */
export function checkSignature(
  publicKey: string,
  req: SignedRequest,
  nowSeconds = Math.floor(Date.now() / 1000),
): string {
  const name = req.header(PEER_HEADER);
  const createdText = req.header(CREATED_HEADER);
  const signature = req.header(SIGNATURE_HEADER);
  if (!name || !createdText || !signature) throw refused('unsigned', 'the request is not signed by a peer');
  if (!/^\d{1,12}$/.test(createdText)) throw refused('bad_signature', 'the request time is not a number');
  const created = Number(createdText);
  if (Math.abs(nowSeconds - created) > MAX_SKEW_SECONDS) {
    throw refused('stale_request', `the request time is more than ${MAX_SKEW_SECONDS} s from this service's clock`);
  }
  if (!verifyBytes(publicKey, signingInput(req.method, req.pathAndQuery, created, req.body), signature)) {
    throw refused('bad_signature', `the signature is not ${name}'s`);
  }
  return name;
}

/**
 * Checks a request against the stored key of the active peer it names, and
 * answers that peer: checkSignature, and an unknown or ended peer refused.
 */
export function verifyRequest(db: Db, req: SignedRequest, nowSeconds = Math.floor(Date.now() / 1000)): PeerRow {
  const name = req.header(PEER_HEADER);
  if (!name) throw refused('unsigned', 'the request is not signed by a peer');
  const peer = db.get<PeerRow>("SELECT * FROM peers WHERE name = ? COLLATE NOCASE AND state = 'active'", name);
  if (!peer) throw refused('unknown_peer', `no active peering with ${name}`);
  checkSignature(peer.public_key, req, nowSeconds);
  return peer;
}

/** The request in a Hono context, for the signature check; Hono caches the body, so routes still read it. */
export async function signedRequest(c: Context): Promise<SignedRequest> {
  const url = new URL(c.req.url);
  return {
    method: c.req.method,
    pathAndQuery: url.pathname + url.search,
    header: (name) => c.req.header(name),
    body: new Uint8Array(await c.req.arrayBuffer()),
  };
}

/**
 * Middleware for the signed part of /federation/v1/: sets `peer`. Routes
 * registered before it, such as `about`, stay unsigned.
 */
export function requirePeer(db: Db): MiddlewareHandler<{ Variables: { peer: PeerRow } }> {
  return async (c, next) => {
    c.set('peer', verifyRequest(db, await signedRequest(c)));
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
export function fetchPeer<T = unknown>(
  identity: ServiceIdentity,
  peer: Pick<PeerRow, 'name' | 'url'>,
  method: string,
  path: string,
  json?: unknown,
): Promise<T> {
  const body = json === undefined ? new Uint8Array() : new TextEncoder().encode(JSON.stringify(json));
  const headers: Record<string, string> = signRequest(identity, method, path, body);
  if (json !== undefined) headers['content-type'] = 'application/json';
  return send<T>(peer.name, new URL(path, peer.url), {
    method,
    headers,
    body: json === undefined ? undefined : body,
  });
}

/** GET /federation/v1/about of a service at `url`, unsigned: before a peering, its name and key. */
export async function fetchAbout(url: string): Promise<FederationAbout> {
  const about = await send<Partial<FederationAbout> | undefined>(url, new URL('/federation/v1/about', url), {
    method: 'GET',
  });
  if (
    about?.version !== 1 ||
    typeof about.name !== 'string' ||
    !SERVER_NAME.test(about.name) ||
    typeof about.public_key !== 'string' ||
    Buffer.from(about.public_key, 'base64url').length !== 32
  ) {
    throw new HttpError(502, 'not_a_peer', `${url} does not answer as a Vault Colab service`);
  }
  return about as FederationAbout;
}

async function send<T>(who: string, url: URL, init: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(PEER_TIMEOUT_MS) });
  } catch (err) {
    const why = err instanceof Error ? (err.cause instanceof Error ? err.cause.message : err.message) : String(err);
    throw new HttpError(502, 'peer_unreachable', `${who} could not be reached: ${why}`.slice(0, 500));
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
      `${who} answered ${res.status}${typeof message === 'string' ? `: ${message}` : ''}`.slice(0, 500),
      { peer_status: res.status, peer_error: typeof error === 'string' ? error : null },
    );
  }
  return parsed as T;
}
