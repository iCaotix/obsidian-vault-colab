import { type SetupLinkInfo, setupLink } from '@vault-colab/shared';
import qrcode from 'qrcode-generator';
import { type Db, inDays } from './db.ts';
import { randomToken, tokenHash } from './security.ts';
import type { SetupCodeRow } from './store/rows.ts';
import { insertSetupCode, markSetupCodeUsed, workingSetupCode } from './store/setup-codes.ts';
import { userById } from './store/users.ts';
import { vaultById } from './store/vaults.ts';

// Setup links (design doc: Accounts): the admin makes one for an account, and
// opening it on a device logs that device in, without a password. A code
// works once and for SETUP_DAYS, like an invite, and exists only as a hash.

export const SETUP_DAYS = 7;

/** The link as a QR code: modules a side, and one SVG path of the dark ones, without the quiet zone. */
export function qrCode(text: string): { size: number; path: string } {
  // Error correction M: a printed sheet survives a fold or a smudge.
  const q = qrcode(0, 'M');
  q.addData(text, 'Byte');
  q.make();
  const size = q.getModuleCount();
  const parts: string[] = [];
  for (let row = 0; row < size; row++) {
    for (let col = 0; col < size; col++) {
      if (!q.isDark(row, col)) continue;
      // One run of dark modules in the row is one rectangle.
      let end = col;
      while (end + 1 < size && q.isDark(row, end + 1)) end++;
      parts.push(`M${col} ${row}h${end - col + 1}v1h-${end - col + 1}z`);
      col = end;
    }
  }
  return { size, path: parts.join('') };
}

/**
 * A new setup code for a user, and its link. The code is in this answer only;
 * the table keeps its hash.
 */
export function createSetupLink(
  db: Db,
  serviceUrl: string,
  input: { userId: number; vaultId: number | null; createdBy: number },
): SetupLinkInfo {
  const code = randomToken(24);
  const expires = inDays(SETUP_DAYS);
  const id = insertSetupCode(db, { codeHash: tokenHash(code), ...input, expiresAt: expires });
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
 * Take a setup code: the row, marked used by this device, when it is known,
 * unused, unexpired, and its account is an active one of this service. Null
 * otherwise. Runs inside the caller's transaction.
 */
export function takeSetupCode(db: Db, code: string, deviceName: string): SetupCodeRow | null {
  const row = workingSetupCode(db, tokenHash(code));
  if (!row) return null;
  markSetupCodeUsed(db, row.id, deviceName);
  return row;
}
