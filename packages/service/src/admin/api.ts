import type { z } from 'zod';

// Requests to the service, with the session token. The token is in
// sessionStorage. Thus it goes away with the tab.

const KEY = 'vault-colab-admin-token';

function stored(): string | null {
  try {
    return sessionStorage.getItem(KEY);
  } catch {
    return null;
  }
}

let token = stored();

/** True if this tab has a session. */
export const loggedIn = (): boolean => token !== null;

/** Stores the token of a new session, or deletes it with null. */
export function setToken(value: string | null): void {
  token = value;
  try {
    if (value) sessionStorage.setItem(KEY, value);
    else sessionStorage.removeItem(KEY);
  } catch {
    // the page still operates until the next load
  }
}

/**
 * The body of a request, in the form that the schema of the service accepts
 * (http/schemas.ts). Thus the fields of the page and the service always agree.
 */
export type Body<Schema extends z.ZodType> = z.input<Schema>;

/** An error from the service, with its code. */
export class ApiError extends Error {
  readonly code: string | undefined;

  constructor(message: string, code: string | undefined) {
    super(message);
    this.code = code;
  }
}

/** The message of an error that ended the session. The login then shows, and not a notice. */
export const LOGGED_OUT = 'logged out';

let sessionEnded: (message: string) => void = () => {};

/** Sets the function that runs when the service ends the session. The app then shows the login. */
export function onSessionEnd(handler: (message: string) => void): void {
  sessionEnded = handler;
}

/**
 * Sends a request and returns its JSON answer of type T. A 401 ends the
 * session. Other errors throw an ApiError.
 */
export async function api<T = void>(method: string, path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(path, { method, headers, body: body === undefined ? null : JSON.stringify(body) });
  const text = await res.text();
  const data = text ? (JSON.parse(text) as { error?: string; message?: string }) : null;
  if (res.status === 401 && path !== '/login' && path !== '/setup') {
    sessionEnded('The session ended. Log in again.');
    throw new Error(LOGGED_OUT);
  }
  if (!res.ok) throw new ApiError(data?.message ?? data?.error ?? `HTTP ${res.status}`, data?.error);
  return data as T;
}
