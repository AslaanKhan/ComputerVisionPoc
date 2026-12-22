// An org's people as platform staff see them (the contract audit, item 1): the list "View as…" picks from.
// Platform staff are left out: nobody can view as a staff member (§11.3, TARGET_IS_STAFF). The caller has
// already checked platform.impersonate or platform.orgs.read on this org (orgs.js members()).
import { z } from 'zod';
import { parseInput } from '../tenancy/errors.js';

const DEFAULT_LIMIT = 100;
export const membersSchema = z.strictObject({
  q: z.string().trim().max(100).optional(),
  limit: z.number().int().min(1).max(200).optional(),
});

/** ILIKE pattern for a plain search text (its own % and _ are literal). */
const likeOf = (text) => `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

/**
 * @param {import('../db/tx.js').Queryable} q
 * @param {string} orgId
 * @param {unknown} input  {q?, limit?}
 * @returns {Promise<{ items: ReadonlyArray<{ userId: string, name: string, email: string, roleKey: string|null,
 *   roleName: string, status: string }>, truncated: boolean }>}
 */
export async function listOrgMembers(q, orgId, input = {}) {
  const filter = parseInput(membersSchema, input);
  const limit = filter.limit ?? DEFAULT_LIMIT;
  const params = [orgId, limit + 1];
  const search = filter.q ? `and (u.display_name ilike $3 or u.email::text ilike $3)` : '';
  if (filter.q) params.push(likeOf(filter.q));
  const { rows } = await q.query(`select u.id, u.display_name, u.email::text as email, r.key as role_key, r.name as role_name,
      m.status
    from app.memberships m join app.users u on u.id = m.user_id join app.roles r on r.id = m.role_id
    where m.org_id = $1 and not u.is_platform_staff
      and not exists (select 1 from app.platform_staff ps where ps.user_id = u.id and ps.revoked_at is null) ${search}
    order by lower(u.display_name), u.id limit $2`, params);
  const items = rows.slice(0, limit).map((r) => Object.freeze({ userId: r.id, name: r.display_name, email: r.email,
    roleKey: r.role_key ?? null, roleName: r.role_name, status: r.status }));
  return Object.freeze({ items: Object.freeze(items), truncated: rows.length > limit });
}
