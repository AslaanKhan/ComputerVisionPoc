// "Give access" for people and groups already in the org: a member's org role, new grants on many places and
// the grants they replace, all in one transaction (all of it, or nothing). Every part goes through the same
// checks as the one-at-a-time routes: members.js for the role, grants.js for each grant, access-roles.js for
// a list of permissions. Also the places of the org to choose from, read from the database (no recorder is asked).

import { can } from '../policy/can.js';
import { assertSeen, lockReplaced, lockSubject, lockedLimits } from './access-current.js';
import { audited, authorize, checkDeps, orgIdOf, runInOrg, userIdOf } from './actor.js';
import { giveAccessSchema } from './access-shape.js';
import { withRoles } from './access-roles.js';
import { TenancyError, invalid, parseInput } from './errors.js';
import { createGrantIn, grantsOfSubject, revokeGrantIn } from './grants.js';
import { changeMemberIn } from './members.js';
import { ROLE_UNIQUE } from './roles.js';

function authorizeGive(actor, body) {
  if (body.access.length > 0 || body.revoke.length > 0) authorize(actor, 'grants.manage');
  if (body.roleId !== undefined) {
    if (body.subject.type !== 'user') throw invalid('roleId', 'A group has no role of its own. Give it access to everything instead.');
    authorize(actor, 'members.manage');
  }
  if (body.subject.type === 'user' && body.subject.id === userIdOf(actor)) throw invalid('subject', 'You cannot change your own access.');
}

const placeOf = (r) => ({ id: r.id, name: r.name });

/** @param {import('./actor.js').Deps} deps */
export function createAccessService(deps) {
  checkDeps(deps);
  return Object.freeze({
    /**
     * @param {import('./actor.js').Actor} actor
     * @param {unknown} input  {subject, roleId?, access: [{resource, roleId | permissions, …limits}], revoke: [grant ids],
     *   seen?: {roleId?, grantIds}}  seen: what the screen showed; STALE when it is no longer so
     * @returns {Promise<{ subject: { type: string, id: string }, grants: object[], added: number, revoked: number }>}
     *   grants: all the active grants the subject has now
     */
    async give(actor, input) {
      const body = parseInput(giveAccessSchema, input);
      authorizeGive(actor, body);
      const orgId = orgIdOf(actor);
      return runInOrg(deps, actor, { write: true, unique: ROLE_UNIQUE }, async (q) => {
        const { roleId } = await lockSubject(q, orgId, body.subject);
        await assertSeen(q, orgId, body.subject, roleId, body.seen);
        const replaced = await lockReplaced(q, orgId, body.subject, body.revoke);
        const kept = lockedLimits(actor, replaced, body.access);
        if (body.roleId !== undefined) await changeMemberIn(deps, actor, q, body.subject.id, { roleId: body.roleId });
        for (const id of body.revoke) {
          if (!(await revokeGrantIn(deps, actor, q, id))) throw new TenancyError('STALE');
        }
        const access = await withRoles(deps, actor, q, body.access);
        for (const place of access) await createGrantIn(deps, actor, q, { ...place, subject: body.subject }, { kept: kept(place.resource) });
        await audited(deps, actor, q, { action: 'access.give', resourceType: body.subject.type, resourceId: body.subject.id,
          details: { roleId: body.roleId ?? null, added: access.length, revoked: body.revoke.length } });
        return Object.freeze({ subject: Object.freeze(body.subject), grants: await grantsOfSubject(q, orgId, body.subject),
          added: access.length, revoked: body.revoke.length });
      });
    },

    /** Sites, recorders and cameras the actor sees, with the ids grants use. Cameras a recorder stopped listing are left out. */
    async places(actor) {
      authorize(actor, 'grants.manage');
      const orgId = orgIdOf(actor);
      const sees = (ref) => can(actor.principal, 'recorders.read', { orgId, ...ref }, actor.ctx, actor.snapshot).allow;
      return runInOrg(deps, actor, { write: false }, async (q) => {
        const read = async (sql) => (await q.query(sql, [orgId])).rows;
        const sites = await read('select id, name from app.sites where org_id = $1 order by lower(name), id');
        const recorders = await read('select id, name, site_id from app.recorders where org_id = $1 order by lower(name), id');
        const cameras = await read(`select id, name, camera_no, recorder_id from app.cameras
          where org_id = $1 and present order by camera_no, id`);
        const shown = recorders.filter((r) => sees({ type: 'recorder', recorderId: r.id }));
        const ids = new Set(shown.map((r) => r.id));
        const siteIds = new Set(shown.map((r) => r.site_id));
        return Object.freeze({
          sites: sites.filter((s) => siteIds.has(s.id) || sees({ type: 'site', siteId: s.id })).map(placeOf),
          recorders: shown.map((r) => ({ ...placeOf(r), siteId: r.site_id })),
          cameras: cameras.filter((c) => ids.has(c.recorder_id))
            .map((c) => ({ ...placeOf(c), cameraNo: c.camera_no, recorderId: c.recorder_id })),
        });
      });
    },
  });
}
