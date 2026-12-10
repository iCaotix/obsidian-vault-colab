import { type SetupLinkInfo, setupLink } from '@vault-colab/shared';
import qrcode from 'qrcode-generator';
import { type Db, inDays, now } from './db.ts';
import { randomToken, tokenHash } from './security.ts';

// Setup links (design doc: Accounts): the admin makes one for an account, and
// opening it on a device logs that device in, without a password. A code
// works once and for SETUP_DAYS, like an invite, and exists only as a hash.

export const SETUP_DAYS = 7;

export interface SetupCodeRow {
  id: number;
  code_hash: string;
  user_id: number;
  vault_id: number | null;
  created_by: number | null;
  created_at: string;
  expires_at: string;
  used_at: string | null;
  used_device: string | null;
}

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
  const { id } = db.run(
    'INSERT INTO setup_codes (code_hash, user_id, vault_id, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)',
    tokenHash(code),
    input.userId,
    input.vaultId,
    input.createdBy,
    now(),
    expires,
  );
  const user = db.get<{ username: string; author_name: string }>(
    'SELECT username, author_name FROM users WHERE id = ?',
    input.userId,
  )!;
  const vault =
    input.vaultId === null
      ? null
      : (db.get<{ name: string }>('SELECT name FROM vaults WHERE id = ?', input.vaultId)?.name ?? null);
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
  const row = db.get<SetupCodeRow>(
    `SELECT c.* FROM setup_codes c JOIN users u ON u.id = c.user_id
     WHERE c.code_hash = ? AND c.used_at IS NULL AND c.expires_at >= ? AND u.state = 'active' AND u.peer_id IS NULL`,
    tokenHash(code),
    now(),
  );
  if (!row) return null;
  db.run('UPDATE setup_codes SET used_at = ?, used_device = ? WHERE id = ?', now(), deviceName, row.id);
  return row;
}
