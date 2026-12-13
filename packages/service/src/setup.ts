import { type SetupLinkInfo, setupLink } from '@vault-colab/shared';
import qrcode from 'qrcode-generator';
import { type Db, inDays } from './db.ts';
import { randomToken, tokenHash } from './security.ts';
import type { SetupCodeRow } from './store/rows.ts';
import { insertSetupCode, markSetupCodeUsed, workingSetupCode } from './store/setup-codes.ts';
import { userById } from './store/users.ts';
import { vaultById } from './store/vaults.ts';

// Setup links (design doc: Accounts). An admin makes a link for an account, or
// a user makes one for a device of their own. The link logs the device on which
// it opens in, without a password.
//
// The code operates one time, and the service stores only its hash. A link from
// the admin is valid for SETUP_DAYS, the same as an invite, because it goes out
// on paper or by mail. A link from the user is valid for OWN_SETUP_MINUTES,
// because the user has the second device with them.

export const SETUP_DAYS = 7;
export const OWN_SETUP_MINUTES = 15;

/**
 * The link as a QR code: the number of modules on each side, and one SVG path
 * of the dark modules, without the empty border.
 */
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

/**
 * Makes a new setup code for a user, and its link. The code is only in this
 * answer, and the table contains its hash.
 */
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
 * Uses a setup code. Returns its row, with this device as its user, if the code
 * is known, not used and not expired. Its account must be an active account of
 * this service. If not, returns null. Runs inside the transaction of the
 * caller.
 */
export function takeSetupCode(db: Db, code: string, deviceName: string): SetupCodeRow | null {
  const row = workingSetupCode(db, tokenHash(code));
  if (!row) return null;
  markSetupCodeUsed(db, row.id, deviceName);
  return row;
}
