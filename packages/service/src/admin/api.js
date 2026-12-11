// @ts-check

// Requests to the service, with the session token. The token is kept in
// sessionStorage, so it ends with the tab.

const KEY = 'vault-colab-admin-token';

const store = {
  get() {
    try {
      return sessionStorage.getItem(KEY);
    } catch {
      return null;
    }
  },
  /** @param {string | null} token */
  set(token) {
    try {
      if (token) sessionStorage.setItem(KEY, token);
      else sessionStorage.removeItem(KEY);
    } catch {
      // the page still works for this load
    }
  },
};

let token = store.get();

/** Whether this tab has a session. */
export const loggedIn = () => token !== null;

/**
 * Keep a new session's token, or forget it with null.
 * @param {string | null} value
 */
export function setToken(value) {
  token = value;
  store.set(value);
}

/** An error the service answered, with its code. */
export class ApiError extends Error {
  /**
   * @param {string} message
   * @param {string | undefined} code
   */
  constructor(message, code) {
    super(message);
    this.code = code;
  }
}

/** @type {(message: string) => void} */
let sessionEnded = () => {};

/**
 * What to do when the service ends the session: main.js shows the login.
 * @param {(message: string) => void} handler
 */
export function onSessionEnd(handler) {
  sessionEnded = handler;
}

/**
 * A request, and its JSON answer. A 401 ends the session; another error throws an ApiError.
 * @param {string} method
 * @param {string} path
 * @param {unknown} [body]
 * @returns {Promise<any>}
 */
export async function api(method, path, body) {
  /** @type {Record<string, string>} */
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  if (res.status === 401 && path !== '/login' && path !== '/setup') {
    sessionEnded('The session ended. Log in again.');
    throw new Error('logged out');
  }
  if (!res.ok) throw new ApiError(data?.message ?? data?.error ?? `HTTP ${res.status}`, data?.error);
  return data;
}
