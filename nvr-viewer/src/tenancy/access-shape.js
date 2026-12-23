// The shape of "Invite and give access": one list of places, each with what may be done there (a role, or the
// permissions themselves, for which access-roles.js finds or makes a role) and its own limits. Used by an
// invitation (src/identity/invitation-access.js) and for people and groups already here (access.js). Pure.

import { z } from 'zod';
import { conditionFields, grantResource } from './grant-shape.js';
import { permissionList } from './roles.js';
import { uuid } from './validate.js';

/** At most this many places in one request (one grant each, in one transaction). */
export const MAX_PLACES = 200;

const place = z.strictObject({
  resource: grantResource, roleId: uuid.optional(),
  permissions: permissionList.refine((list) => list.length > 0, { message: 'Choose at least one thing they can do.' }).optional(),
  ...conditionFields,
}).refine((p) => (p.roleId === undefined) !== (p.permissions === undefined),
  { message: 'Give a role or a list of permissions for each place, not both.' });

const keyOf = (p) => `${p.resource.type}:${p.resource.id}`;

/** The places to give, each once. */
export const accessListSchema = z.array(place).max(MAX_PLACES).superRefine((list, ctx) => {
  const seen = new Set();
  list.forEach((p, i) => {
    if (seen.has(keyOf(p))) ctx.addIssue({ code: 'custom', path: [i, 'resource'], message: 'This place is listed twice.' });
    seen.add(keyOf(p));
  });
});

/** More shares than this for one person or group are not a screen's: only a bound on the request. */
const MAX_SEEN = 5000;

/** POST /api/orgs/:org/access. seen: the role and the shares the screen showed (optional, for API callers). */
export const giveAccessSchema = z.strictObject({
  subject: z.strictObject({ type: z.enum(['user', 'group']), id: uuid }),
  roleId: uuid.optional(),
  access: accessListSchema.default([]),
  revoke: z.array(uuid).max(MAX_PLACES).default([]).transform((ids) => [...new Set(ids)]),
  seen: z.strictObject({ roleId: uuid.nullable().optional(), grantIds: z.array(uuid).max(MAX_SEEN) }).optional(),
}).refine((v) => v.roleId !== undefined || v.access.length > 0 || v.revoke.length > 0, { message: 'Nothing to change.' });
