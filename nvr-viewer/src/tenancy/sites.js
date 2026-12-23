// Sites (spec §12.2, T6.1): read where the caller may see recorders, changed with sites.manage (the
// org.sites feature). A site that still holds recorders is not deleted. A recorder moves between sites only
// with recorders.manage on both: the one it leaves and the one it joins.

import { z } from 'zod';
import { plainName } from '../identity/names.js';
import { can } from '../policy/can.js';
import { audited, authorize, checkDeps, notFound, orgIdOf, runInOrg } from './actor.js';
import { TenancyError, parseInput } from './errors.js';
import { timeZone, uuid } from './validate.js';

const name = plainName(80);
const address = z.string().trim().max(300);
const createSchema = z.strictObject({ name, timezone: timeZone, address: address.optional() });
const patchSchema = z.strictObject({ name: name.optional(), timezone: timeZone.optional(),
  address: address.nullable().optional() })
  .refine((v) => Object.values(v).some((x) => x !== undefined), { message: 'Nothing to change.' });

const UNIQUE = Object.freeze({ sites_org_id_name_key: 'NAME_TAKEN' });
const SITE_SQL = `select s.id, s.name, s.timezone, s.address, s.created_at,
    (select count(*)::int from app.recorders r where r.org_id = s.org_id and r.site_id = s.id) as recorder_count
  from app.sites s where s.org_id = $1`;

/**
 * @typedef {{ id: string, name: string, timezone: string, address: string|null, recorderCount: number,
 *   createdAt: Date }} SiteView
 */

/** @returns {SiteView} */
const toView = (row) => Object.freeze({ id: row.id, name: row.name, timezone: row.timezone,
  address: row.address ?? null, recorderCount: row.recorder_count, createdAt: row.created_at });

const siteRef = (actor, siteId) => ({ type: 'site', orgId: orgIdOf(actor), siteId });

async function readSite(q, orgId, siteId) {
  const { rows } = await q.query(`${SITE_SQL} and s.id = $2`, [orgId, siteId]);
  if (!rows[0]) throw notFound();
  return toView(rows[0]);
}

async function moveRecorder(deps, actor, recorderId, toSiteId) {
  const orgId = orgIdOf(actor);
  return runInOrg(deps, actor, { write: true }, async (q) => {
    const { rows } = await q.query(`select id, site_id from app.recorders where org_id = $1 and id = $2 for update`,
      [orgId, recorderId]);
    if (!rows[0]) throw notFound();
    authorize(actor, 'recorders.manage', siteRef(actor, rows[0].site_id));
    authorize(actor, 'recorders.manage', siteRef(actor, toSiteId));
    await q.query('update app.recorders set site_id = $3 where org_id = $1 and id = $2', [orgId, recorderId, toSiteId]);
    await audited(deps, actor, q, { action: 'recorder.move', resourceType: 'recorder', resourceId: recorderId,
      details: { fromSiteId: rows[0].site_id, toSiteId } });
    return Object.freeze({ id: recorderId, siteId: toSiteId });
  });
}

/** @param {import('./actor.js').Deps} deps */
export function createSitesService(deps) {
  checkDeps(deps);
  return Object.freeze({
    /** The sites where the caller may see recorders. @returns {Promise<SiteView[]>} */
    async list(actor) {
      return runInOrg(deps, actor, { write: false }, async (q) => {
        const { rows } = await q.query(`${SITE_SQL} order by lower(s.name), s.id`, [orgIdOf(actor)]);
        return Object.freeze(rows.filter((r) => can(actor.principal, 'recorders.read', siteRef(actor, r.id),
          actor.ctx, actor.snapshot).allow).map(toView));
      });
    },

    /** @returns {Promise<SiteView>} */
    async create(actor, input) {
      const body = parseInput(createSchema, input);
      authorize(actor, 'sites.manage');
      return runInOrg(deps, actor, { write: true, unique: UNIQUE }, async (q) => {
        const { rows } = await q.query(`insert into app.sites (org_id, name, timezone, address) values ($1, $2, $3, $4)
          returning id`, [orgIdOf(actor), body.name, body.timezone, body.address ?? null]);
        await audited(deps, actor, q, { action: 'site.create', resourceType: 'site', resourceId: rows[0].id,
          details: { name: body.name } });
        return readSite(q, orgIdOf(actor), rows[0].id);
      });
    },

    /** address: null clears it. @returns {Promise<SiteView>} */
    async patch(actor, givenSiteId, input) {
      const siteId = parseInput(uuid, givenSiteId);
      const body = parseInput(patchSchema, input);
      authorize(actor, 'sites.manage');
      return runInOrg(deps, actor, { write: true, unique: UNIQUE }, async (q) => {
        const { rows } = await q.query(`update app.sites set name = coalesce($3, name), timezone = coalesce($4, timezone),
            address = case when $5::boolean then $6 else address end
          where org_id = $1 and id = $2 returning id`, [orgIdOf(actor), siteId, body.name ?? null,
          body.timezone ?? null, body.address !== undefined, body.address ?? null]);
        if (!rows[0]) throw notFound();
        await audited(deps, actor, q, { action: 'site.update', resourceType: 'site', resourceId: siteId,
          details: { fields: Object.keys(body) } });
        return readSite(q, orgIdOf(actor), siteId);
      });
    },

    /** Deletes an empty site (its grants go with it). */
    async remove(actor, givenSiteId) {
      const siteId = parseInput(uuid, givenSiteId);
      authorize(actor, 'sites.manage');
      await runInOrg(deps, actor, { write: true }, async (q) => {
        const site = await readSite(q, orgIdOf(actor), siteId);
        if (site.recorderCount > 0) throw new TenancyError('SITE_NOT_EMPTY', { details: { recorders: site.recorderCount } });
        await q.query('delete from app.sites where org_id = $1 and id = $2', [orgIdOf(actor), siteId]);
        await audited(deps, actor, q, { action: 'site.delete', resourceType: 'site', resourceId: siteId,
          details: { name: site.name } });
      });
    },

    /**
     * Moves a recorder to another site of the org: recorders.manage on both sites.
     * @returns {Promise<{ id: string, siteId: string }>}
     */
    async moveRecorder(actor, givenRecorderId, givenToSiteId) {
      const recorderId = parseInput(uuid, givenRecorderId);
      const toSiteId = parseInput(uuid, givenToSiteId);
      return moveRecorder(deps, actor, recorderId, toSiteId);
    },
  });
}
