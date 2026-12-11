import type { z } from 'zod';

// Requests to the service, with the session token. The token is kept in
// sessionStorage, so it ends with the tab.

const KEY = 'vault-colab-admin-token';

function stored(): string | null {
  try {
    return sessionStorage.getItem(KEY);
  } catch {
    return null;
  }
}

let token = stored();

/** Whether this tab has a session. */
export const loggedIn = (): boolean => token !== null;

/** Keep a new session's token, or forget it with null. */
export function setToken(value: string | null): void {
  token = value;
  try {
    if (value) sessionStorage.setItem(KEY, value);
    else sessionStorage.removeItem(KEY);
  } catch {
    // the page still works for this load
  }
}

/**
 * The body of a request, as the service's schema for it takes it
 * (http/schemas.ts): the page and the service cannot disagree on a field.
 */
export type Body<Schema extends z.ZodType> = z.input<Schema>;

/** An error the service answered, with its code. */
export class ApiError extends Error {
  readonly code: string | undefined;

  constructor(message: string, code: string | undefined) {
    super(message);
    this.code = code;
  }
}

/** The message of an error that ended the session: the login shows instead of a notice. */
export const LOGGED_OUT = 'logged out';

let sessionEnded: (message: string) => void = () => {};

/** What to do when the service ends the session: the app shows the login. */
export function onSessionEnd(handler: (message: string) => void): void {
  sessionEnded = handler;
}

/**
 * A request, and its JSON answer of type T. A 401 ends the session; another
 * error throws an ApiError.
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
