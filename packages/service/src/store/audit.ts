import type { AuditEntry } from '@vault-colab/shared';
import { type Db, now } from '../db.ts';

// The audit log (design doc: Accounts, admin page), for the admin: who did an
// action on accounts, vaults, repos and shares, and which action. Entries
// contain names, and not only ids. Thus an entry is still correct after the
// deletion of its row. Entries never contain secrets or note content: no
// tokens, codes, passwords or file contents.

/** The database deletes entries that are older than this. */
export const AUDIT_DAYS = 365;
const PRUNE_EVERY_MS = 3_600_000;

export class AuditLog {
  private readonly db: Db;
  private prunedAt = 0;

  constructor(db: Db) {
    this.db = db;
  }

  record(actor: string | null, action: string, target: string | null = null, detail: string | null = null): void {
    const clip = (s: string | null) => (s === null ? null : s.slice(0, 500));
    this.db.run(
      'INSERT INTO audit_log (at, actor, action, target, detail) VALUES (?, ?, ?, ?, ?)',
      now(),
      clip(actor),
      action,
      clip(target),
      clip(detail),
    );
    if (Date.now() - this.prunedAt > PRUNE_EVERY_MS) {
      this.prunedAt = Date.now();
      this.db.run('DELETE FROM audit_log WHERE at < ?', new Date(Date.now() - AUDIT_DAYS * 86_400_000).toISOString());
    }
  }

  /** The newest entries, or the entries before a given entry. The newest entry is first. */
  list(before: number | null, limit: number): AuditEntry[] {
    return before === null
      ? this.db.all<AuditEntry>('SELECT * FROM audit_log ORDER BY id DESC LIMIT ?', limit)
      : this.db.all<AuditEntry>('SELECT * FROM audit_log WHERE id < ? ORDER BY id DESC LIMIT ?', before, limit);
  }
}
