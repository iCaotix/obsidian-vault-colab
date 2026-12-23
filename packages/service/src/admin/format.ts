/** Empty if there is no time. */
export const when = (iso: string | null | undefined): string => (iso ? new Date(iso).toLocaleString() : '');

/** 512 KiB, 12.3 MiB, 2.05 GiB. */
export const size = (bytes: number | null | undefined): string => {
  if (bytes == null) return '';
  if (bytes < 1024 ** 2) return `${Math.ceil(bytes / 1024)} KiB`;
  return bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(2)} GiB` : `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
};

export const mib = (bytes: number | null | undefined): string =>
  bytes == null ? '' : `${(bytes / 1024 ** 2).toFixed(0)} MiB`;

/** "3 min ago", "5 h ago", "2 days ago". */
export const ago = (iso: string | null | undefined): string => {
  if (!iso) return '';
  const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  if (s < 90) return 'just now';
  if (s < 90 * 60) return `${Math.round(s / 60)} min ago`;
  if (s < 36 * 3600) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} days ago`;
};

export const dots = (...parts: (string | null | undefined | false)[]): string => parts.filter(Boolean).join(' · ');
