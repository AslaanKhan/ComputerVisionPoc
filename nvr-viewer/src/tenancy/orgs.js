// The org itself (spec §12.2): read by any member, its name and security settings changed with
// org.settings, each security setting also needing its own feature. Plan, status and parent are platform
// actions (nvr_app cannot write them).

import { z } from 'zod';
import { plainName } from '../identity/names.js';
import { ipInList } from '../policy/cidr.js';
import { checkFeature } from '../policy/can.js';
import { audited, authorize, checkDeps, heldAt, notFound, orgIdOf, runInOrg } from './actor.js';
import { TenancyError, fromDeny, parseInput } from './errors.js';
import { cidrList } from './validate.js';

/** The feature each security setting needs, on top of org.settings. */
const SECURITY_FEATURES = Object.freeze({
  require2fa: 'security.require2fa',
  ipAllowlist: 'sharing.ipAllowlist',
  supportApprovalRequired: 'support.approvalRequired',
  sessionIdleHours: null,
  supportEmails: null,
});
const MAX_IDLE_HOURS = 720;

const securitySchema = z.strictObject({
  require2fa: z.boolean().optional(),
  sessionIdleHours: z.number().int().min(1).max(MAX_IDLE_HOURS).optional(),
  ipAllowlist: cidrList.nullable().optional(),
  supportApprovalRequired: z.boolean().optional(),
  // The "support session started" emails to the Owners and Admins: on unless false; null goes back to on.
  supportEmails: z.boolean().nullable().optional(),
});
const patchSchema = z.strictObject({
  name: plainName(100).optional(),
  security: securitySchema.optional(),
}).refine((v) => v.name !== undefined || (v.security && Object.keys(v.security).length > 0),
  { message: 'Nothing to change.' });

const ORG_COLUMNS = 'id, slug, name, kind, plan_key, status, parent_org_id, security';

/**
 * @typedef {{ id: string, slug: string, name: string, kind: string, plan: string, status: string,
 *   parent: { id: string } | null, security: Record<string, unknown> }} OrgView
 */

/** @returns {OrgView} */
function toView(row) {
  return Object.freeze({
    id: row.id, slug: row.slug, name: row.name, kind: row.kind, plan: row.plan_key, status: row.status,
    parent: row.parent_org_id ? Object.freeze({ id: row.parent_org_id }) : null, security: row.security ?? {},
  });
}

/** Each security key asked for needs its feature; an IP list must keep the caller's own address in. */
function checkSecurity(actor, security) {
  for (const key of Object.keys(security)) {
    const denied = checkFeature(actor.snapshot, SECURITY_FEATURES[key]);
    if (denied) throw fromDeny(denied);
  }
  const list = security.ipAllowlist;
  if (Array.isArray(list) && actor.ctx.ip && !ipInList(actor.ctx.ip, list)) {
    throw new TenancyError('VALIDATION', { message: 'This list would lock you out. Add your own address to it.',
      details: { issues: [{ path: 'security.ipAllowlist', message: 'Your own address is not in the list.' }] } });
  }
}

/** @param {import('./actor.js').Deps} deps */
export function createOrgsService(deps) {
  checkDeps(deps);
  return Object.freeze({
    /** Any right in the org (membership or a grant) may read it. @returns {Promise<OrgView>} */
    async get(actor) {
      if (heldAt(actor).size === 0) throw notFound();
      return runInOrg(deps, actor, { write: false }, async (q) => {
        const { rows } = await q.query(`select ${ORG_COLUMNS} from app.orgs where id = $1`, [orgIdOf(actor)]);
        if (!rows[0]) throw notFound();
        return toView(rows[0]);
      });
    },

    /** @returns {Promise<OrgView>} */
    async patch(actor, input) {
      const body = parseInput(patchSchema, input);
      authorize(actor, 'org.settings');
      const security = body.security ?? {};
      checkSecurity(actor, security);
      const set = Object.fromEntries(Object.entries(security).filter(([, v]) => v !== null));
      const clear = Object.keys(security).filter((k) => security[k] === null);
      return runInOrg(deps, actor, { write: true }, async (q) => {
        const { rows } = await q.query(`update app.orgs set name = coalesce($2, name),
            security = (security || $3::jsonb) - $4::text[]
          where id = $1 returning ${ORG_COLUMNS}`, [orgIdOf(actor), body.name ?? null, JSON.stringify(set), clear]);
        if (!rows[0]) throw notFound();
        await audited(deps, actor, q, { action: 'org.update', resourceType: 'org', resourceId: rows[0].id,
          details: { name: body.name !== undefined, security: Object.keys(security) } });
        return toView(rows[0]);
      });
    },
  });
}
