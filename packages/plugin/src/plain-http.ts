import { t } from './i18n/index.ts';

/**
 * A warning for a service URL that sends the password and the session token
 * without encryption. The plugin does not reject the URL, because a user can
 * select plain HTTP for a service on their own LAN.
 */
export function plainHttpWarning(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:') return null;
  if (['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)) return null;
  return t('http.warning');
}
