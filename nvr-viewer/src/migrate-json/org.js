// The MoreYeahs org that today's data moves into (spec §16.3): a top-level customer org, not the
// platform org. Made if missing, with its data key and the site "Main site"; its Owner role goes to the
// first super admin's account (when there is one yet, and only while it has no active Owner), so the same
// person can work in it directly.
// Runs inside the migration's system transaction (nvr_system).

export const TARGET_ORG = Object.freeze({ slug: 'moreyeahs', name: 'MoreYeahs', kind: 'business', plan: 'enterprise' });
export const FIRST_SITE = Object.freeze({ name: 'Main site', timezone: 'Asia/Kolkata' });

/** The first active super admin (oldest grant), or null. */
async function firstSuperAdmin(q) {
  const { rows } = await q.query(`select ps.user_id from app.platform_staff ps
      join app.roles r on r.id = ps.platform_role_id
      join app.users u on u.id = ps.user_id
    where ps.revoked_at is null and r.org_id is null and r.scope = 'platform' and r.key = 'super_admin' and u.status = 'active'
    order by ps.granted_at, ps.user_id limit 1`);
  return rows[0]?.user_id ?? null;
}

/**
 * Makes the user Owner of the org while it has no active Owner; otherwise changes nothing. Bootstrap
 * (src/platform/bootstrap.js) calls it too, so migrate:json and bootstrap may run in either order.
 * @param {import('../db/tx.js').Queryable} q
 * @param {string} orgId
 * @param {string} userId
 * @returns {Promise<boolean>}  whether the user was made Owner
 */
export async function ownerIfNone(q, orgId, userId) {
  const { rowCount } = await q.query(`insert into app.memberships (org_id, user_id, role_id)
    select $1, $2, r.id from app.roles r where r.org_id is null and r.key = 'owner'
      and not exists (select 1 from app.memberships m join app.roles o on o.id = m.role_id
        where m.org_id = $1 and m.status = 'active' and o.org_id is null and o.key = 'owner')
    on conflict do nothing`, [orgId, userId]);
  return rowCount === 1;
}

/**
 * The org with the target's address, and whether it is the one the migration or bootstrap made: a
 * top-level business org that nobody created (the console and integrators always record who did).
 */
async function readTargetRow(q) {
  const { rows: [org] } = await q.query(`select id, (parent_org_id is null and kind = $2 and created_by is null) as trusted
    from app.orgs where slug = $1`, [TARGET_ORG.slug, TARGET_ORG.kind]);
  return org ?? null;
}

/**
 * The target org's id when it is the one the migration or bootstrap made, else null (bootstrap then
 * makes nobody its Owner).
 * @param {import('../db/tx.js').Queryable} q
 * @returns {Promise<string|null>}
 */
export async function trustedTargetOrgId(q) {
  const org = await readTargetRow(q);
  return org?.trusted ? org.id : null;
}

/**
 * Finds the org, or only reads (a dry run) without making anything. Refuses an org with the target's
 * address that the migration or bootstrap did not make.
 * @param {import('../db/tx.js').Queryable} q
 * @returns {Promise<{ orgId: string, siteId: string|null }|null>}
 */
export async function findTargetOrg(q) {
  const org = await readTargetRow(q);
  if (!org) return null;
  if (!org.trusted) {
    throw new Error(`An org with the address "${TARGET_ORG.slug}" exists, but the migration did not make it (it is under `
      + 'another org, is not a business org, or someone created it). Nothing was moved: rename that org and run again.');
  }
  const site = (await q.query('select id from app.sites where org_id = $1 order by created_at, id limit 1', [org.id])).rows[0];
  return { orgId: org.id, siteId: site?.id ?? null };
}

/**
 * Makes sure MoreYeahs exists with a data key, a site and an Owner.
 * @param {import('../db/tx.js').Queryable} q
 * @param {{ createForOrg: (q: any, orgId: string) => Promise<unknown> }} orgKeys
 * @returns {Promise<{ orgId: string, siteId: string, created: boolean, ownerUserId: string|null }>}
 */
export async function ensureTargetOrg(q, orgKeys) {
  const plan = (await q.query('select 1 from app.plans where key = $1', [TARGET_ORG.plan])).rows[0];
  if (!plan) throw new Error(`The plan "${TARGET_ORG.plan}" is not in the database: start the app once so the catalogue is synced.`);
  let found = await findTargetOrg(q);
  const created = !found;
  if (!found) {
    const { rows: [org] } = await q.query(`insert into app.orgs (slug, name, kind, plan_key) values ($1, $2, $3, $4) returning id`,
      [TARGET_ORG.slug, TARGET_ORG.name, TARGET_ORG.kind, TARGET_ORG.plan]);
    await orgKeys.createForOrg(q, org.id);
    found = { orgId: org.id, siteId: null };
  }
  const siteId = found.siteId ?? (await q.query('insert into app.sites (org_id, name, timezone) values ($1, $2, $3) returning id',
    [found.orgId, FIRST_SITE.name, FIRST_SITE.timezone])).rows[0].id;
  const ownerUserId = await firstSuperAdmin(q);
  if (ownerUserId) await ownerIfNone(q, found.orgId, ownerUserId);
  return { orgId: found.orgId, siteId, created, ownerUserId };
}
