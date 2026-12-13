import type { AdminOverview, AdminSessionInfo, AdminStatus } from '@vault-colab/shared';
import { Hono } from 'hono';
import { endSession } from '../domain/accounts.ts';
import { badRequest } from '../errors.ts';
import { type Deps, type Env, param } from '../http/context.ts';
import * as S from '../http/schemas.ts';
import { cgroupMemory, snapshotInfo } from '../status.ts';
import { allRepos } from '../store/repos.ts';
import { sessionList } from '../store/sessions.ts';
import { shareList } from '../store/shares.ts';
import { vaultOverview } from '../store/vaults.ts';

// The data of the service for the admin page (design doc: Accounts, admin
// page): all the sessions, the status of the service, the audit log, and an
// overview of vaults, repos and shares. It never contains note content or
// credentials.

export function adminServiceRoutes(deps: Deps) {
  const r = new Hono<Env>();
  const { db, config, repos, autosave, audit, federation, connections } = deps;

  r.get('/admin/sessions', (c) => {
    return c.json(
      sessionList(db).map(
        ({ token_hash, ...s }): AdminSessionInfo => ({ ...s, current: token_hash === c.get('sessionHash') }),
      ),
    );
  });

  r.delete('/admin/sessions/:id', (c) => {
    endSession(deps, c.get('user'), param(c, 'id'), 'any');
    return c.body(null, 204);
  });

  /**
   * How the service runs, for Status on the admin page: the memory of the
   * process and the container, the connections, the last database snapshot, and
   * the condition of each repo.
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
    } satisfies AdminStatus);
  });

  /** The audit log, with the newest entries first and 100 entries at a time. `?before=<id>` gives older entries. */
  r.get('/admin/audit', (c) => {
    const before = c.req.query('before');
    const parsed = before === undefined ? null : S.id.safeParse(before);
    if (parsed && !parsed.success) throw badRequest('before must be the id of an entry');
    return c.json(audit.list(parsed ? parsed.data : null, 100));
  });

  /** Vaults, repos and shares, for the admin page. They never contain note content or credentials. */
  r.get('/admin/overview', (c) => {
    const vaults = vaultOverview(db);
    const repoRows = allRepos(db).map((r) => {
      const { public_key: _, ...info } = repos.info(r);
      return info;
    });
    return c.json({ vaults, repos: repoRows, shares: shareList(db) } satisfies AdminOverview);
  });

  return r;
}
