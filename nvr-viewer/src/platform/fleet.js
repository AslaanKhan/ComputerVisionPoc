// T7.2: an integrator's fleet view (spec §6, `health.fleet`; §14.3 scenario 7): a health summary of every
// customer org: recorders, how many are online, cameras present, and when a camera was last seen.
//
// Within the caller's rights: customers.manage and health.view in the integrator, the integrator's plan
// including health.fleet, and per customer org its own plan including recorder health (health.recorder);
// a customer org without it shows its counts but no health. Whether a recorder is online is live state, not
// in the database: deps.status(publicIds) gives it (the app's connection status); without it, online and
// offline are null (unknown). Runs as nvr_system after can() has authorised (customer orgs are invisible
// to nvr_app).

import { checkFeature } from '../policy/can.js';
import { readSnapshot } from '../policy/snapshot.js';
import { authorize, heldAt, orgIdOf } from '../tenancy/actor.js';
import { TenancyError, fromDeny } from '../tenancy/errors.js';
import { checkPlatformDeps, refuse } from './common.js';

/**
 * @typedef {{ online: boolean, lastSeenAt?: string|null }} RecorderStatus
 * @typedef {(publicIds: string[]) => Promise<Map<string, RecorderStatus>>|Map<string, RecorderStatus>} StatusSource
 */

const iso = (v) => (v instanceof Date ? v.toISOString() : v ?? null);

/** The caller may see the fleet: the permissions in the integrator, and its plan's fleet view. */
function requireFleet(actor) {
  authorize(actor, 'customers.manage');
  if (actor.snapshot.org.kind !== 'integrator') throw refuse('NOT_AN_INTEGRATOR', 409, undefined, 'Only an integrator has customer orgs.');
  const denied = checkFeature(actor.snapshot, 'health.fleet');
  if (denied) throw fromDeny(denied);
  if (!heldAt(actor).has('health.view')) throw new TenancyError('PERMISSION_DENIED');
}

function summarise(recorders, statuses) {
  const known = statuses ? recorders.map((r) => statuses.get(r.public_id)).filter(Boolean) : [];
  const online = statuses ? known.filter((s) => s.online).length : null;
  return Object.freeze({
    recorders: recorders.length,
    online,
    offline: statuses ? recorders.length - online : null,
    cameras: recorders.reduce((n, r) => n + r.cameras, 0),
    lastSeenAt: recorders.map((r) => iso(r.last_seen_at)).filter(Boolean).sort().at(-1) ?? null,
  });
}

/** @param {import('./common.js').PlatformDeps & { status?: StatusSource }} deps */
export function createFleetService(deps) {
  checkPlatformDeps(deps);
  const run = (fn) => deps.sys.system('platform-console', fn);

  return Object.freeze({
    /** Every customer org with its health (null where its plan has no recorder health), and the totals. */
    async fleet(actor) {
      requireFleet(actor);
      const rows = await run(async (q) => {
        const children = (await q.query(`select id, slug, name, status, plan_key from app.orgs where parent_org_id = $1
          order by name`, [orgIdOf(actor)])).rows;
        const recorders = (await q.query(`select r.org_id, r.public_id,
            (select count(*)::int from app.cameras c where c.recorder_id = r.id and c.present) as cameras,
            (select max(c.last_seen_at) from app.cameras c where c.recorder_id = r.id) as last_seen_at
          from app.recorders r where r.org_id = any($1::uuid[])`, [children.map((c) => c.id)])).rows;
        const withHealth = new Set();
        for (const c of children) {
          const { snapshot } = await readSnapshot(q, { orgId: c.id, userId: null, now: actor.ctx.now });
          if (!checkFeature(snapshot, 'health.recorder')) withHealth.add(c.id);
        }
        return { children, recorders, withHealth };
      });
      const statuses = deps.status ? await deps.status(rows.recorders.map((r) => r.public_id)) : null;
      const items = rows.children.map((c) => {
        const own = rows.recorders.filter((r) => r.org_id === c.id);
        return Object.freeze({ org: Object.freeze({ id: c.id, slug: c.slug, name: c.name, status: c.status, plan: c.plan_key }),
          recorders: own.length, health: rows.withHealth.has(c.id) ? summarise(own, statuses) : null });
      });
      const counted = items.filter((i) => i.health);
      const sum = (k) => (counted.some((i) => i.health[k] === null) ? null : counted.reduce((n, i) => n + i.health[k], 0));
      return Object.freeze({ items: Object.freeze(items), totals: Object.freeze({ orgs: items.length,
        recorders: items.reduce((n, i) => n + i.recorders, 0), online: sum('online'), offline: sum('offline'), cameras: sum('cameras') }) });
    },
  });
}
