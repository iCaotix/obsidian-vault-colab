import type { ErrorResponse } from '@vault-collab/shared';

/** An answer of the service with an error. An error without an answer has a different type. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly paths: string[];
  /** For `upload_offset`: the position where the next piece starts. */
  readonly received: number | null;
  /** For `protocol_version`: the side that must be updated. */
  readonly outdated: 'client' | 'service' | null;

  constructor(status: number, body: ErrorResponse | null) {
    super(body?.message ?? body?.error ?? `HTTP ${status}`);
    this.name = 'ApiError';
    this.status = status;
    this.code = body?.error ?? `http_${status}`;
    this.paths = body?.paths ?? [];
    this.received = body?.received ?? null;
    this.outdated = body?.outdated ?? null;
  }
}
