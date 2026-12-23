import { type SetupLinkInfo, setupLink } from '@vault-collab/shared';
import qrcode from 'qrcode-generator';
import { type Db, inDays } from './db.ts';
import { randomToken, tokenHash } from './security.ts';
import type { SetupCodeRow } from './store/rows.ts';
import { insertSetupCode, markSetupCodeUsed, workingSetupCode } from './store/setup-codes.ts';
import { userById } from './store/users.ts';
import { vaultById } from './store/vaults.ts';

// Setup links (docs/design/accounts.md). A link from the admin is valid for
// SETUP_DAYS, because it goes out on paper or by mail. A link from the user is
// valid for OWN_SETUP_MINUTES, because the user has the second device with
// them.

export const SETUP_DAYS = 7;
export const OWN_SETUP_MINUTES = 15;

/** The number of modules on each side, and one SVG path of the dark modules, without the empty border. */
export function qrCode(text: string): { size: number; path: string } {
  // Error correction M: a scanner can read a printed sheet with a fold or a mark on it.
  const q = qrcode(0, 'M');
  q.addData(text, 'Byte');
  q.make();
  const size = q.getModuleCount();
  const parts: string[] = [];
  for (let row = 0; row < size; row++) {
    for (let col = 0; col < size; col++) {
      if (!q.isDark(row, col)) continue;
      // Adjacent dark modules in a row are one rectangle.
      let end = col;
      while (end + 1 < size && q.isDark(row, end + 1)) end++;
      parts.push(`M${col} ${row}h${end - col + 1}v1h-${end - col + 1}z`);
      col = end;
    }
  }
  return { size, path: parts.join('') };
}

/** The code is only in this answer. The table contains its hash. */
export function createSetupLink(
  db: Db,
  serviceUrl: string,
  input: { userId: number; vaultId: number | null; createdBy: number; expiresAt?: string },
): SetupLinkInfo {
  const code = randomToken(24);
  const expires = input.expiresAt ?? inDays(SETUP_DAYS);
  const { userId, vaultId, createdBy } = input;
  const id = insertSetupCode(db, { codeHash: tokenHash(code), userId, vaultId, createdBy, expiresAt: expires });
  const user = userById(db, input.userId)!;
  const vault = input.vaultId === null ? null : (vaultById(db, input.vaultId)?.name ?? null);
  const link = setupLink(serviceUrl, code);
  return {
    id,
    code,
    link,
    qr: qrCode(link),
    username: user.username,
    author_name: user.author_name,
    vault,
    service_url: serviceUrl,
    expires_at: expires,
  };
}

/**
 * Returns the row of the code, with this device as its user. Null if the code is
 * not valid, or if its account is not an active account of this service. Runs
 * inside the transaction of the caller.
 */
export function takeSetupCode(db: Db, code: string, deviceName: string): SetupCodeRow | null {
  const row = workingSetupCode(db, tokenHash(code));
  if (!row) return null;
  markSetupCodeUsed(db, row.id, deviceName);
  return row;
}
