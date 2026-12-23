// The shape of a grant (spec §3.8, §8.2, §12.3): the input schemas, the resource a grant row covers, and
// the view returned to callers. Pure.

import { z } from 'zod';
import { cidrList, timeZone, uuid } from './validate.js';

const HH_MM = /^([01]\d|2[0-3]):[0-5]\d$/;
const MAX_WINDOWS = 28;
const MAX_PLAYBACK_DAYS = 3650;

const day = z.number().int().min(1).max(7);
const scheduleWindow = z.strictObject({
  days: z.array(day).min(1).max(7).refine((d) => new Set(d).size === d.length, { message: 'A day is repeated.' }),
  from: z.string().regex(HH_MM, { message: 'Use HH:MM.' }),
  to: z.string().refine((s) => s === '24:00' || HH_MM.test(s), { message: 'Use HH:MM (or 24:00).' }),
}).refine((w) => w.from !== w.to, { message: 'A window cannot start and end at the same time.' });

/** {tz, windows: [{days: ISO weekdays, from, to}]} as the policy engine reads it (schedule.js). */
export const scheduleSchema = z.strictObject({ tz: timeZone, windows: z.array(scheduleWindow).min(1).max(MAX_WINDOWS) });

const when = z.iso.datetime({ offset: true });
/** The limits a grant may carry (dates, weekly hours, networks, age of recordings) and its note. */
export const conditionFields = Object.freeze({
  validFrom: when.nullable().optional(),
  validUntil: when.nullable().optional(),
  schedule: scheduleSchema.nullable().optional(),
  ipAllow: cidrList.nullable().optional(),
  playbackMaxDays: z.number().int().min(1).max(MAX_PLAYBACK_DAYS).nullable().optional(),
  note: z.string().trim().max(300).nullable().optional(),
});

const subject = z.strictObject({ type: z.enum(['user', 'group', 'org']), id: uuid });
export const grantResource = z.strictObject({ type: z.enum(['org', 'site', 'recorder', 'camera']), id: uuid });

export const createGrantSchema = z.strictObject({ subject, resource: grantResource, roleId: uuid, ...conditionFields });
export const patchGrantSchema = z.strictObject({ roleId: uuid.optional(), ...conditionFields })
  .refine((v) => Object.values(v).some((x) => x !== undefined), { message: 'Nothing to change.' });
export const grantFilterSchema = z.strictObject({ resource: grantResource.optional(), subject: subject.optional() });

/** Input field -> grants column, for the fields a patch may set. */
export const GRANT_COLUMNS = Object.freeze({
  roleId: 'role_id', validFrom: 'valid_from', validUntil: 'valid_until', schedule: 'schedule',
  ipAllow: 'ip_allow', playbackMaxDays: 'playback_max_days', note: 'note',
});
/** The SQL type each column's parameter is cast to. */
export const GRANT_CASTS = Object.freeze({
  role_id: 'uuid', valid_from: 'timestamptz', valid_until: 'timestamptz', schedule: 'jsonb', ip_allow: 'cidr[]',
  playback_max_days: 'int', note: 'text',
});

/** A field value as a query parameter. */
export const toParam = (key, value) => (key === 'schedule' && value !== null ? JSON.stringify(value) : value);

/**
 * The limits of a grant as someone may read them: its networks and note are for those who manage shares
 * (as the list of grants is); others are told only that there is a network limit.
 * @param {object} g @param {readonly string[]} fields @param {boolean} all  may they manage shares?
 */
export function limitsFor(g, fields, all) {
  const shown = all ? fields : fields.filter((k) => k !== 'ipAllow' && k !== 'note');
  return { ...Object.fromEntries(shown.map((k) => [k, g[k] ?? null])), ...(!all && g.ipAllow?.length ? { ipRestricted: true } : {}) };
}

/** Does a validity window end after it starts (when both ends are given)? */
export const validWindow = (from, until) => !from || !until || Date.parse(until) > Date.parse(from);

/** The column holding the id of each resource type. */
export const RESOURCE_COLUMN = Object.freeze({ site: 'site_id', recorder: 'recorder_id', camera: 'camera_id' });
export const SUBJECT_COLUMN = Object.freeze({ user: 'subject_user_id', group: 'subject_group_id',
  org: 'subject_org_id' });

/**
 * The policy ResourceRef for an input resource or a grant row's resource.
 * @param {string} orgId
 * @param {{ resource_type: string, site_id?: string, recorder_id?: string, camera_id?: string }} row
 * @returns {import('../policy/tree.js').ResourceRef}
 */
export function grantResourceRef(orgId, row) {
  switch (row.resource_type) {
    case 'site': return { type: 'site', orgId, siteId: row.site_id };
    case 'recorder': return { type: 'recorder', orgId, recorderId: row.recorder_id };
    case 'camera': return { type: 'camera', orgId, cameraId: row.camera_id };
    default: return { type: 'org', orgId };
  }
}

/** The ResourceRef of an input {type, id}. */
export function inputResourceRef(orgId, input) {
  const column = RESOURCE_COLUMN[input.type];
  return grantResourceRef(orgId, column ? { resource_type: input.type, [column]: input.id } : { resource_type: 'org' });
}

/**
 * @typedef {{ id: string, subject: { type: string, id: string, name: string|null, email?: string|null },
 *   resource: { type: string, id: string, name: string|null }, role: { id: string, name: string },
 *   validFrom: Date|null, validUntil: Date|null, schedule: object|null, ipAllow: string[]|null,
 *   playbackMaxDays: number|null, note: string|null, crossOrg: boolean, createdAt: Date,
 *   revokedAt: Date|null }} GrantView  names are null where the caller cannot see them (another org)
 */

/** @returns {GrantView} */
export function toGrantView(row) {
  const subjectId = row[SUBJECT_COLUMN[row.subject_type]];
  const resourceId = row.resource_type === 'org' ? row.org_id : row[RESOURCE_COLUMN[row.resource_type]];
  const subjectName = { user: row.user_name, group: row.group_name, org: row.subject_org_name }[row.subject_type];
  return Object.freeze({
    id: row.id,
    subject: Object.freeze({ type: row.subject_type, id: subjectId, name: subjectName ?? null,
      ...(row.subject_type === 'user' ? { email: row.user_email ?? null } : {}) }),
    resource: Object.freeze({ type: row.resource_type, id: resourceId, name: row.resource_name ?? null }),
    role: Object.freeze({ id: row.role_id, name: row.role_name }),
    validFrom: row.valid_from ?? null, validUntil: row.valid_until ?? null, schedule: row.schedule ?? null,
    ipAllow: row.ip_list ?? null, playbackMaxDays: row.playback_max_days ?? null, note: row.note ?? null,
    crossOrg: row.cross_org === true, createdAt: row.created_at, revokedAt: row.revoked_at ?? null,
  });
}
