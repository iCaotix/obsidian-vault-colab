import { Hono } from 'hono';
import { badRequest, notFound } from '../errors.ts';
import { type Deps, type Env, param } from '../http/context.ts';
import * as S from '../http/schemas.ts';
import { cgroupMemory, snapshotInfo } from '../status.ts';
import { allRepos } from '../store/repos.ts';
import { deleteSession, sessionById, sessionList } from '../store/sessions.ts';
import { shareList } from '../store/shares.ts';
import { vaultOverview } from '../store/vaults.ts';

// The admin page's view of the service (design doc: Accounts, admin page):
// every session, the service's status, the audit log, and an overview of
// vaults, repos and shares, never note content or credentials.

export function adminServiceRoutes(deps: Deps) {
  const r = new Hono<Env>();
  const { db, config, repos, autosave, audit, federation, connections } = deps;

  r.get('/admin/sessions', (c) => {
    return c.json(
      sessionList<{ id: number }>(db).map(({ token_hash, ...s }) => ({
        ...s,
        current: token_hash === c.get('sessionHash'),
      })),
    );
  });

  r.delete('/admin/sessions/:id', (c) => {
    const ended = sessionById(db, param(c, 'id'));
    if (!deleteSession(db, param(c, 'id'))) throw notFound();
    audit.record(c.get('user').username, 'session.ended', ended?.username ?? null, ended?.device_name ?? null);
    return c.body(null, 204);
  });

  /**
   * How the service runs, for the admin page's Status: process and container
   * memory, connections, the last database snapshot, and each repo's health.
   */
  r.get('/admin/status', async (c) => {
    const memory = process.memoryUsage();
    const repoRows = allRepos(db);
    return c.json({
      service: {
        name: federation.identity.name,
        url: federation.url,
        schema_version: db.schemaVersion(),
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
          autosave_failed_at: autosave.failedAtOf(r.id),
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
    const vaults = vaultOverview(db);
    const repoRows = allRepos(db).map((r) => {
      const { public_key: _, ...info } = repos.info(r);
      return info;
    });
    return c.json({ vaults, repos: repoRows, shares: shareList(db) });
  });

  return r;
}
