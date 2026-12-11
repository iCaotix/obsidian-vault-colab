import { type Db, now } from '../db.ts';

// The audit log (design doc: Accounts, admin page): who did what to accounts,
// vaults, repos and shares, for the admin. Names, never ids alone, so an entry
// still reads right after the row it names is gone. Never a secret or note
// content: no tokens, codes, passwords or file contents.

/** Entries older than this go. */
export const AUDIT_DAYS = 365;
const PRUNE_EVERY_MS = 3_600_000;

export interface AuditEntry {
  id: number;
  at: string;
  /** Username of who did it; null for no one logged in, as a failed login. */
  actor: string | null;
  /** What happened, such as `account.created` or `repo.disconnected`. */
  action: string;
  /** What it happened to: a username, a vault's name, a repo's URL. */
  target: string | null;
  detail: string | null;
}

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

  /** The newest entries, or those before an entry, newest first. */
  list(before: number | null, limit: number): AuditEntry[] {
    return before === null
      ? this.db.all<AuditEntry>('SELECT * FROM audit_log ORDER BY id DESC LIMIT ?', limit)
      : this.db.all<AuditEntry>('SELECT * FROM audit_log WHERE id < ? ORDER BY id DESC LIMIT ?', before, limit);
  }
}
