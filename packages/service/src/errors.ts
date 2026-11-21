import type { ContentfulStatusCode } from 'hono/utils/http-status';

/** An error that maps to one JSON response: `{ error: code, message, ...extra }`. */
export class HttpError extends Error {
  readonly status: ContentfulStatusCode;
  readonly code: string;
  readonly extra: Record<string, unknown>;

  constructor(status: ContentfulStatusCode, code: string, message?: string, extra: Record<string, unknown> = {}) {
    super(message ?? code);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

export const notFound = (what = 'not_found') => new HttpError(404, what);
export const forbidden = (message?: string) => new HttpError(403, 'forbidden', message);
export const conflict = (code: string, message?: string, extra?: Record<string, unknown>) =>
  new HttpError(409, code, message, extra);
export const badRequest = (message: string) => new HttpError(400, 'bad_request', message);
