import { ApiError } from '../api.ts';

// The identity of the user in a live note (design doc: Live co-editing): the
// name and the color that other users see at the cursor. This file also lists
// the answers that mean that a note cannot be live. All other answers mean that
// there is no connection to the service.

/**
 * The name and the color that other users see at the cursor. Each person has
 * one color, which is the same on all devices. The color is in hex, because
 * y-codemirror.next adds an alpha value to it for the selection.
 */
export function liveUser(name: string, colorKey = name): { name: string; color: string; colorLight: string } {
  let hash = 0;
  for (const c of colorKey) hash = (hash * 31 + c.charCodeAt(0)) | 0;
  const color = hslToHex(Math.abs(hash) % 360, 0.7, 0.45);
  return { name, color, colorLight: `${color}33` };
}

export function hslToHex(h: number, s: number, l: number): string {
  const f = (n: number) => {
    const k = (n + h / 30) % 12;
    const v = l - s * Math.min(l, 1 - l) * Math.max(-1, Math.min(k - 3, 9 - k, 1));
    return Math.round(v * 255)
      .toString(16)
      .padStart(2, '0');
  };
  return `#${f(0)}${f(8)}${f(4)}`;
}

/** The answers of the service when a note cannot be live. All other answers mean "no connection, try again". */
const REFUSALS = new Set([
  'unauthenticated',
  'forbidden',
  'too_many_documents',
  'too_many_connections',
  'too_large',
  'rate_limited',
]);

/**
 * True if the service rejected the live note. Then the note is not live. False
 * if there is no connection. Then the editor tries again.
 */
export const liveRefused = (e: unknown): boolean =>
  e instanceof ApiError ? e.status < 500 : e instanceof Error && REFUSALS.has(e.message);
