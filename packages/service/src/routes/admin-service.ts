import { Hono } from 'hono';
import { now } from '../db.ts';
import { badRequest, notFound } from '../errors.ts';
import { type Deps, type Env, param } from '../http/context.ts';
import * as S from '../http/schemas.ts';
import type { RepoRow } from '../repos.ts';
import { cgroupMemory, snapshotInfo } from '../status.ts';

// The admin page's view of the service (design doc: Accounts, admin page):
// every session, the service's status, the audit log, and an overview of
// vaults, repos and shares, never note content or credentials.

export function adminServiceRoutes(deps: Deps) {
  const r = new Hono<Env>();
  const { db, config, repos, audit, federation, connections } = deps;

  r.get('/admin/sessions', (c) => {
    return c.json(
      db
        .all<{ id: number; token_hash: string }>(
          `SELECT s.id, s.token_hash, u.username, s.device_name, s.client_version, s.created_at, s.last_used_at,
             s.expires_at
           FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.expires_at >= ? ORDER BY s.last_used_at DESC`,
          now(),
        )
        .map(({ token_hash, ...s }) => ({ ...s, current: token_hash === c.get('sessionHash') })),
    );
  });

  r.delete('/admin/sessions/:id', (c) => {
    const ended = db.get<{ username: string; device_name: string }>(
      'SELECT u.username, s.device_name FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id = ?',
      param(c, 'id'),
    );
    if (db.run('DELETE FROM sessions WHERE id = ?', param(c, 'id')).changes === 0) throw notFound();
    audit.record(c.get('user').username, 'session.ended', ended?.username ?? null, ended?.device_name ?? null);
    return c.body(null, 204);
  });

  /**
   * How the service runs, for the admin page's Status: process and container
   * memory, connections, the last database snapshot, and each repo's health.
   */
  r.get('/admin/status', async (c) => {
    const memory = process.memoryUsage();
    const repoRows = db.all<RepoRow>('SELECT * FROM repos ORDER BY id');
    return c.json({
      service: {
        name: federation.identity.name,
        url: federation.url,
        schema_version: db.get<{ user_version: number }>('PRAGMA user_version')!.user_version,
        node: process.version,
        started_at: new Date(Date.now() - process.uptime() * 1000).toISOString(),
        memory: {
          rss: memory.rss,
          heap_used: memory.heapUsed,
          heap_total: memory.heapTotal,
          container: await cgroupMemory(),
        },
        connections: connections?.() ?? null,
        snapshot: await snapshotInfo(config),
        autosave_hour: config.autosaveHour,
      },
      repos: await Promise.all(
        repoRows.map(async (r) => ({
          id: r.id,
          url: r.url,
          branch: r.branch,
          state: r.state,
          state_detail: r.state_detail,
          size_bytes: r.size_bytes,
          size_alert_step: r.size_alert_step,
          autosave: r.autosave,
          autosave_idle_minutes: r.autosave_idle_minutes,
          last_fetch_at: repos.lastFetchAt(r.id),
          autosave_failed_at: repos.autosaveFailedAt(r.id),
          unsaved: await repos.unsavedCount(r).catch(() => null),
        })),
      ),
    });
  });

  /** The audit log, newest first, 100 at a time: `?before=<id>` for older entries. */
  r.get('/admin/audit', (c) => {
    const before = c.req.query('before');
    const parsed = before === undefined ? null : S.id.safeParse(before);
    if (parsed && !parsed.success) throw badRequest('before is an entry id');
    return c.json(audit.list(parsed ? parsed.data : null, 100));
  });

  /** Vaults, repos and shares, for the admin page. Never note content, never credentials. */
  r.get('/admin/overview', (c) => {
    const vaults = db.all(
      `SELECT v.id, v.user_id, u.username, u.peer_id IS NOT NULL AS remote, v.name,
         (SELECT COUNT(*) FROM mounts m WHERE m.vault_id = v.id) AS mounts,
         (SELECT m.repo_id FROM mounts m WHERE m.vault_id = v.id AND m.kind = 'root') AS repo_id,
         (SELECT COUNT(*) FROM mounts m JOIN shares s ON s.id = m.share_id
           WHERE m.vault_id = v.id AND s.state IN ('active', 'broken')) AS shared_folders,
         (SELECT r.url FROM mounts m JOIN repos r ON r.id = m.repo_id WHERE m.vault_id = v.id AND m.kind = 'root') AS repo
       FROM vaults v JOIN users u ON u.id = v.user_id ORDER BY u.username, v.name`,
    );
    const repoRows = db.all<RepoRow>('SELECT * FROM repos ORDER BY id').map((r) => {
      const { public_key: _, ...info } = repos.info(r);
      return info;
    });
    const shares = db.all(
      `SELECT s.id, r.url AS repo, s.path, o.username AS shared_by, u.username AS recipient, s.mode, s.state,
         s.created_at, s.accepted_at, s.revoked_at
       FROM shares s JOIN repos r ON r.id = s.repo_id JOIN users o ON o.id = s.created_by
       JOIN users u ON u.id = s.recipient_id ORDER BY s.id DESC`,
    );
    return c.json({ vaults, repos: repoRows, shares });
  });

  return r;
}
