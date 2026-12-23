import { ApiError } from '../api-error.ts';

/**
 * Each person has one color, which is the same on all devices. The color is in
 * hex, because the selection adds an alpha value to it.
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

const REFUSALS = new Set([
  'unauthenticated',
  'forbidden',
  'too_many_documents',
  'too_many_connections',
  'too_large',
  'rate_limited',
]);

/** False if there is no connection. Then the editor tries again. */
export const liveRefused = (e: unknown): boolean =>
  e instanceof ApiError ? e.status < 500 : e instanceof Error && REFUSALS.has(e.message);
