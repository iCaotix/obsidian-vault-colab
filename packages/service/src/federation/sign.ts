import { createHash } from 'node:crypto';
import type { FederationAbout } from '@vault-colab/shared';
import type { Context, MiddlewareHandler } from 'hono';
import type { Db } from '../db.ts';
import { HttpError } from '../errors.ts';
import { activePeerByName } from '../store/peers.ts';
import type { PeerRow, UserRow } from '../store/rows.ts';
import { activeRemoteUser } from '../store/users.ts';
import { SERVER_NAME, type ServiceIdentity, signBytes, verifyBytes } from './identity.ts';

// Federation (design doc: Federation between services): requests between
// services at /federation/v1/…, signed with the sender's Ed25519 key over
// the receiver's name, method, path and query, a timestamp and the body's
// SHA-256. A small scheme of our own rather than RFC 9421. A signature proves
// which peer sent the request, to whom, and that nothing in it changed: a
// peer cannot pass a request it got on to another one as the sender's; the timestamp bounds how long a
// captured request stays good. Over plain HTTP a request can be replayed
// within that window, so what peers send each other is idempotent.

export const PEER_HEADER = 'vault-colab-peer';
export const CREATED_HEADER = 'vault-colab-created';
export const SIGNATURE_HEADER = 'vault-colab-signature';

/** How far a request's timestamp may be from this service's clock, either way. */
export const MAX_SKEW_SECONDS = 300;

/** How long a request to a peer may take before it counts as unreachable. */
const PEER_TIMEOUT_MS = 15_000;

/** The longest answer taken from a peer: room for a directory of 10,000 users. */
const MAX_PEER_ANSWER_BYTES = 4 * 1024 * 1024;

/** What is signed: `receiver \n method \n path-and-query \n created \n sha256(body) hex`. */
export function signingInput(
  to: string,
  method: string,
  pathAndQuery: string,
  created: number,
  body: Uint8Array,
): Uint8Array {
  const digest = createHash('sha256').update(body).digest('hex');
  return new TextEncoder().encode(
    `${to.toLowerCase()}\n${method.toUpperCase()}\n${pathAndQuery}\n${created}\n${digest}`,
  );
}

/** The headers that sign one request as this service's, to the service named `to`. */
export function signRequest(
  identity: ServiceIdentity,
  to: string,
  method: string,
  pathAndQuery: string,
  body: Uint8Array,
  created = Math.floor(Date.now() / 1000),
): Record<string, string> {
  return {
    [PEER_HEADER]: identity.name,
    [CREATED_HEADER]: String(created),
    [SIGNATURE_HEADER]: signBytes(identity, signingInput(to, method, pathAndQuery, created, body)),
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
 * Checks a request's signature against `publicKey`, as one to the service
 * named `own`, and answers the peer name it carries. Refuses a request without the headers, a timestamp more than
 * MAX_SKEW_SECONDS away, and a signature that does not verify.
 */
export function checkSignature(
  own: string,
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
  if (!verifyBytes(publicKey, signingInput(own, req.method, req.pathAndQuery, created, req.body), signature)) {
    throw refused('bad_signature', `the signature is not ${name}'s for a request to ${own}`);
  }
  return name;
}

/**
 * Checks a request against the stored key of the active peer it names, and
 * answers that peer: checkSignature, and an unknown or ended peer refused.
 */
export function verifyRequest(
  db: Db,
  own: string,
  req: SignedRequest,
  nowSeconds = Math.floor(Date.now() / 1000),
): PeerRow {
  const name = req.header(PEER_HEADER);
  if (!name) throw refused('unsigned', 'the request is not signed by a peer');
  const peer = activePeerByName(db, name);
  if (!peer) throw refused('unknown_peer', `no active peering with ${name}`);
  checkSignature(own, peer.public_key, req, nowSeconds);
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
export function requirePeer(db: Db, own: string): MiddlewareHandler<{ Variables: { peer: PeerRow } }> {
  return async (c, next) => {
    c.set('peer', verifyRequest(db, own, await signedRequest(c)));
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
  return activeRemoteUser(db, `${username}@${peer.name}`, peer.id);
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
  const headers: Record<string, string> = signRequest(identity, peer.name, method, path, body);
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

/** An answer's text; an answer past MAX_PEER_ANSWER_BYTES is cut off, and throws. */
async function limitedText(res: Response): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of res.body ?? []) {
    size += chunk.byteLength;
    if (size > MAX_PEER_ANSWER_BYTES) throw new Error('its answer is too long');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function send<T>(who: string, url: URL, init: RequestInit): Promise<T> {
  let res: Response;
  let text: string;
  try {
    res = await fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(PEER_TIMEOUT_MS) });
    text = await limitedText(res);
  } catch (err) {
    const why = err instanceof Error ? (err.cause instanceof Error ? err.cause.message : err.message) : String(err);
    throw new HttpError(502, 'peer_unreachable', `${who} could not be reached: ${why}`.slice(0, 500));
  }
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
