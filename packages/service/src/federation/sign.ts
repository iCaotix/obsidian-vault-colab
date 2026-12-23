import { createHash } from 'node:crypto';
import {
  type FederationAbout,
  outdatedSide,
  PROTOCOL,
  PROTOCOL_HEADER,
  parseProtocol,
  protocolHeader,
} from '@vault-collab/shared';
import type { Context, MiddlewareHandler } from 'hono';
import type { Db } from '../db.ts';
import { HttpError } from '../errors.ts';
import { activePeerByName } from '../store/peers.ts';
import type { PeerRow, UserRow } from '../store/rows.ts';
import { activeRemoteUser } from '../store/users.ts';
import { SERVER_NAME, type ServiceIdentity, signBytes, verifyBytes } from './identity.ts';

// Signed requests between services at /federation/v1/…
// (docs/design/federation.md). This is a small scheme of this project, and not
// RFC 9421.
//
// The signed data contains the name of the receiver. Thus a peer cannot send a
// received request to a third service as a request of the first sender. The
// timestamp limits the time that a copied request is valid. With plain HTTP, a
// person can send a copied request again in that time. Thus a repeated request
// between peers always has the same result.

export const PEER_HEADER = 'vault-collab-peer';
export const CREATED_HEADER = 'vault-collab-created';
export const SIGNATURE_HEADER = 'vault-collab-signature';

/** The maximum difference between the timestamp of a request and the clock of this service, in the two directions. */
export const MAX_SKEW_SECONDS = 300;

const PEER_TIMEOUT_MS = 15_000;

/** This is sufficient for the largest directory (MAX_USERS in directory.ts). */
const MAX_PEER_ANSWER_BYTES = 4 * 1024 * 1024;

/** `receiver \n method \n path-and-query \n created \n sha256(body) hex`. */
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

/** `to` is the name of the service that receives the request. */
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

export interface SignedRequest {
  method: string;
  pathAndQuery: string;
  header: (name: string) => string | undefined;
  body: Uint8Array;
}

/** `own` is the name of this service. Returns the peer name in the request. */
export function checkSignature(
  own: string,
  publicKey: string,
  req: SignedRequest,
  nowSeconds = Math.floor(Date.now() / 1000),
): string {
  const name = req.header(PEER_HEADER);
  const createdText = req.header(CREATED_HEADER);
  const signature = req.header(SIGNATURE_HEADER);
  if (!name || !createdText || !signature) throw refused('unsigned', 'the request has no signature of a peer');
  if (!/^\d{1,12}$/.test(createdText)) throw refused('bad_signature', 'the request time is not a number');
  const created = Number(createdText);
  if (Math.abs(nowSeconds - created) > MAX_SKEW_SECONDS) {
    throw refused(
      'stale_request',
      `the difference between the request time and the clock of this service is more than ${MAX_SKEW_SECONDS} s`,
    );
  }
  if (!verifyBytes(publicKey, signingInput(own, req.method, req.pathAndQuery, created, req.body), signature)) {
    throw refused('bad_signature', `this is not the signature of ${name} for a request to ${own}`);
  }
  return name;
}

/** Also rejects a peer that is not known or that ended. */
export function verifyRequest(
  db: Db,
  own: string,
  req: SignedRequest,
  nowSeconds = Math.floor(Date.now() / 1000),
): PeerRow {
  const name = req.header(PEER_HEADER);
  if (!name) throw refused('unsigned', 'the request has no signature of a peer');
  const peer = activePeerByName(db, name);
  if (!peer) throw refused('unknown_peer', `no active peering with ${name}`);
  checkSignature(own, peer.public_key, req, nowSeconds);
  return peer;
}

/** Hono caches the body. Thus the routes can still read it. */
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
 * For the signed part of /federation/v1/. Routes that are registered before it,
 * for example `about`, have no signature.
 */
export function requirePeer(db: Db, own: string): MiddlewareHandler<{ Variables: { peer: PeerRow } }> {
  return async (c, next) => {
    c.set('peer', verifyRequest(db, own, await signedRequest(c)));
    await next();
  };
}

/**
 * `jenny` from jennys-server is the row `jenny@jennys-server` of that peer, and
 * never a local user or a user of a different peer.
 */
export function peerUser(db: Db, peer: PeerRow, username: string): UserRow | undefined {
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{1,38}$/.test(username)) return undefined;
  return activeRemoteUser(db, `${username}@${peer.name}`, peer.id);
}

/**
 * If there is no connection to the peer, or the peer answers with an error, this
 * throws a 502. Its `peer_status` and `peer_error` contain the answer of the
 * peer.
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

/** GET /federation/v1/about, without a signature, before a peering. */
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
    throw new HttpError(502, 'not_a_peer', `${url} does not answer as a Vault Collab service`);
  }
  return about as FederationAbout;
}

/** If an answer is longer than MAX_PEER_ANSWER_BYTES, this stops and throws. */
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

async function send<T>(who: string, url: URL, init: RequestInit & { headers?: Record<string, string> }): Promise<T> {
  let res: Response;
  let text: string;
  try {
    res = await fetch(url, {
      ...init,
      headers: { ...init.headers, [PROTOCOL_HEADER]: protocolHeader(PROTOCOL) },
      redirect: 'error',
      signal: AbortSignal.timeout(PEER_TIMEOUT_MS),
    });
    text = await limitedText(res);
  } catch (err) {
    const why = err instanceof Error ? (err.cause instanceof Error ? err.cause.message : err.message) : String(err);
    throw new HttpError(502, 'peer_unreachable', `there is no connection to ${who}: ${why}`.slice(0, 500));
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
  const side = outdatedSide(PROTOCOL, parseProtocol(res.headers.get(PROTOCOL_HEADER)));
  if (side) {
    const [old, other] = side === 'other' ? [who, 'this service'] : ['this service', who];
    throw new HttpError(502, 'peer_protocol', `${old} is too old for ${other} and must be updated`);
  }
  return parsed as T;
}
