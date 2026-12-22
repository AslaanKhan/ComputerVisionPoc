// The shape of guest share links (spec §3.8, §8.2, §9.8, §12.3): the input schema, the cameras a link
// reaches, the view returned to its managers, and the guest principal the policy engine judges. The SQL
// here runs in the caller's q (a tenant transaction to manage links, db.system('share-link') to open one).
import { z } from 'zod';
import { createHash, randomBytes } from 'node:crypto';
import { SHARE_LINK_PERMS } from '../policy/rights.js';
import { TenancyError } from './errors.js';
import { cidrList } from './validate.js';

/** What each kind of link may carry (as rights.js judges it). */
export const KIND_PERMS = Object.freeze({
  camera: Object.freeze(['live.view', 'playback.view']),
  view: Object.freeze(['live.view', 'playback.view']),
  clip: Object.freeze(['exports.download']),
  evidence: Object.freeze(['evidence.download']),
});
export const LINK_KINDS = Object.freeze(Object.keys(KIND_PERMS));

const when = z.iso.datetime({ offset: true });
const PERMS = /** @type {[string, ...string[]]} */ ([...SHARE_LINK_PERMS]);
export const createLinkSchema = z.strictObject({
  resource: z.strictObject({ type: z.enum(/** @type {[string, ...string[]]} */ (LINK_KINDS)), id: z.string().trim().min(1).max(100) }),
  permissions: z.array(z.enum(PERMS)).min(1).max(PERMS.length).transform((p) => [...new Set(p)]),
  validFrom: when.optional(),
  validUntil: when,
  password: z.string().min(8, { message: 'Use at least 8 characters.' }).max(128).optional(),
  maxUses: z.number().int().min(1).max(1_000_000).optional(),
  ipAllow: cidrList.optional(),
  playbackFrom: when.optional(),
  playbackTo: when.optional(),
  label: z.string().trim().max(80).optional(),
}).refine((v) => v.permissions.every((p) => KIND_PERMS[v.resource.type].includes(p)),
  { message: 'This kind of link cannot carry one of these permissions.', path: ['permissions'] })
  .refine((v) => !v.validFrom || Date.parse(v.validUntil) > Date.parse(v.validFrom),
    { message: 'The link must end after it starts.', path: ['validUntil'] })
  .refine((v) => !v.playbackFrom || !v.playbackTo || Date.parse(v.playbackTo) > Date.parse(v.playbackFrom),
    { message: 'The recordings must end after they start.', path: ['playbackTo'] });

export const newToken = () => randomBytes(32).toString('base64url');
export const hashOf = (token) => createHash('sha256').update(token, 'utf8').digest();
export const isToken = (token) => typeof token === 'string' && /^[A-Za-z0-9_-]{43}$/.test(token);

const RESOURCE_COLUMN = Object.freeze({ camera: 'camera_id', view: 'view_id', clip: 'clip_id', evidence: 'evidence_id' });
export const resourceColumn = (type) => RESOURCE_COLUMN[type];

const cameraRef = (orgId, recorderId, cameraNo) => ({ type: 'camera', orgId, recorderId, cameraNo });

/** A view's tiles as camera refs (by recorder public id and camera number), without repeats. */
function viewRefs(orgId, tiles) {
  const seen = new Set();
  const refs = [];
  for (const t of Array.isArray(tiles) ? tiles : []) {
    if (!t || typeof t.nvrId !== 'string' || !Number.isInteger(t.cameraNo)) continue;
    const key = `${t.nvrId}#${t.cameraNo}`;
    if (!seen.has(key)) { seen.add(key); refs.push(cameraRef(orgId, t.nvrId, t.cameraNo)); }
  }
  return refs;
}

/**
 * The resource as it is stored. A view is named by its slug in GET /api/views (its `id` there) and by its
 * uuid in a link row: either is taken, and the view's uuid is returned. A view not in this org keeps the
 * given id, which cameraRefsOf then does not find. Other kinds are unchanged.
 * @param {{ type: string, id: string }} resource @returns {Promise<{ type: string, id: string }>}
 */
export async function storedResource(q, orgId, resource) {
  if (resource.type !== 'view') return resource;
  const { rows } = await q.query(`select id from app.views where org_id = $1 and (id::text = $2 or slug = $2)
    order by (id::text = $2) desc limit 1`, [orgId, resource.id]);
  return rows[0] ? { type: 'view', id: rows[0].id } : resource;
}

/**
 * The cameras a link's resource resolves to (a view: its tiles; a clip or evidence pack: the camera it
 * was taken from), or null when the resource is not there (deleted, another org's, or not visible).
 * @returns {Promise<import('../policy/tree.js').ResourceRef[]|null>}
 */
export async function cameraRefsOf(q, orgId, type, id) {
  if (type === 'camera') {
    const { rows } = await q.query('select id from app.cameras where org_id = $1 and id::text = $2', [orgId, id]);
    return rows[0] ? [{ type: 'camera', orgId, cameraId: rows[0].id }] : null;
  }
  if (type === 'view') {
    const { rows } = await q.query('select tiles from app.views where org_id = $1 and id::text = $2', [orgId, id]);
    return rows[0] ? viewRefs(orgId, rows[0].tiles) : null;
  }
  const table = type === 'clip' ? 'app.clips' : 'app.evidence_packs';
  const { rows } = await q.query(`select recorder_public_id::text as rec, camera_no from ${table}
    where org_id = $1 and id = $2 and deleted_at is null`, [orgId, id]);
  return rows[0] ? [cameraRef(orgId, rows[0].rec.trim(), rows[0].camera_no)] : null;
}

const refKey = (recorderId, cameraNo) => `${recorderId}#${cameraNo}`;

/** What a view link keeps of its cameras (share_links.view_cameras). @param {{ recorderId: string, cameraNo: number }[]} refs */
export const viewCamerasOf = (refs) => refs.map((r) => ({ nvrId: r.recorderId, cameraNo: r.cameraNo }));

/**
 * The cameras a link gives: its resource's (cameraRefsOf); for a view, only those that were in the view
 * when the link was made (view_cameras) and still are. Null when the resource is gone.
 * @param {{ org_id: string, resource_type: string, resource_id: string, view_cameras?: unknown }} row
 */
export async function linkRefsOf(q, row) {
  const refs = await cameraRefsOf(q, row.org_id, row.resource_type, row.resource_id);
  if (!refs || row.resource_type !== 'view') return refs;
  const kept = new Set((Array.isArray(row.view_cameras) ? row.view_cameras : [])
    .filter((c) => c && typeof c.nvrId === 'string' && Number.isInteger(c.cameraNo)).map((c) => refKey(c.nvrId, c.cameraNo)));
  return refs.filter((r) => kept.has(refKey(r.recorderId, r.cameraNo)));
}

/** Refuses a resource that is not there, or (a view) has no cameras. */
export function requireRefs(refs) {
  if (refs === null) throw new TenancyError('VALIDATION', { message: 'That camera, view, clip or evidence pack does not exist here.' });
  if (refs.length === 0) throw new TenancyError('VALIDATION', { message: 'This view has no cameras to share.' });
  return refs;
}

/** The link kinds that share one item (a clip or an evidence pack), not cameras. */
const ITEM_KINDS = new Set(['clip', 'evidence']);
const ms = (d) => (d === null || d === undefined ? null : new Date(d).getTime());
const iso = (d) => (d === null || d === undefined ? null : new Date(d).toISOString());

// A camera's name, or "Camera <n>" when the recorder gave none. `c` is the camera row, `n` its number.
const cameraLabel = (c, n) => `coalesce(nullif(${c}.name, ''), 'Camera ' || ${n})`;
// The camera a clip or evidence pack was taken from: its recorder by public id, then the camera number.
const takenFrom = (t) => `left join app.recorders r on r.org_id = ${t}.org_id and r.public_id = ${t}.recorder_public_id
  left join app.cameras c on c.recorder_id = r.id and c.camera_no = ${t}.camera_no`;

/** The resource's name for people (spec §12.3 list rows): a camera's or view's own, a clip's camera and start. */
const RESOURCE_NAME = `case l.resource_type
    when 'camera' then (select ${cameraLabel('c', 'c.camera_no')} from app.cameras c where c.org_id = l.org_id and c.id = l.camera_id)
    when 'view' then (select v.name from app.views v where v.org_id = l.org_id and v.id = l.view_id)
    when 'clip' then (select ${cameraLabel('c', 'k.camera_no')}
        || coalesce(', ' || to_char(k.start_at at time zone 'UTC', 'YYYY-MM-DD HH24:MI') || ' UTC', '')
      from app.clips k ${takenFrom('k')} where k.org_id = l.org_id and k.id = l.clip_id)
    when 'evidence' then (select 'Evidence: ' || ${cameraLabel('c', 'e.camera_no')}
      from app.evidence_packs e ${takenFrom('e')} where e.org_id = l.org_id and e.id = l.evidence_id)
  end`;

export const LINK_COLUMNS = `l.id, l.org_id, l.resource_type, coalesce(l.camera_id::text, l.view_id::text, l.clip_id, l.evidence_id) as resource_id,
  ${RESOURCE_NAME} as resource_name,
  l.permissions, l.playback_from, l.playback_to, l.valid_from, l.valid_until, (l.password_phc is not null) as has_password,
  l.max_uses, l.use_count, l.ip_allow::text[] as ip_allow, l.label, l.created_by, l.created_at, l.revoked_at, l.view_cameras`;

/**
 * @typedef {{ id: string, resource: { type: string, id: string, name: string|null }, permissions: string[], validFrom: string,
 *   validUntil: string, hasPassword: boolean, maxUses: number|null, useCount: number, ipAllow: string[]|null,
 *   playbackFrom: string|null, playbackTo: string|null, label: string|null, createdBy: string,
 *   createdAt: string, revokedAt: string|null, active: boolean }} ShareLinkView
 */

/** @returns {ShareLinkView} */
export function toLinkView(row, now) {
  const active = row.revoked_at === null && ms(row.valid_until) > now
    && (row.max_uses === null || row.use_count < row.max_uses);
  return Object.freeze({
    id: row.id, resource: Object.freeze({ type: row.resource_type, id: row.resource_id, name: row.resource_name ?? null }),
    permissions: Object.freeze([...row.permissions]), validFrom: iso(row.valid_from), validUntil: iso(row.valid_until),
    hasPassword: row.has_password, maxUses: row.max_uses, useCount: row.use_count,
    ipAllow: row.ip_allow ? Object.freeze([...row.ip_allow]) : null, playbackFrom: iso(row.playback_from),
    playbackTo: iso(row.playback_to), label: row.label, createdBy: row.created_by, createdAt: iso(row.created_at),
    revokedAt: iso(row.revoked_at), active,
  });
}

/**
 * The guest principal of a live link (spec §8.1): its kind (from resource_type: rights.js needs it), the
 * cameras it reaches, for a clip or evidence link its one item (rights.js holds the download on that item
 * alone), its permissions, and its window, address list and stretch of recordings.
 * @returns {import('../policy/can.js').Principal}
 */
export function guestPrincipal(row, refs, sessionId) {
  const shareLink = {
    id: row.id, orgId: row.org_id, kind: row.resource_type, resources: Object.freeze(refs.map((r) => Object.freeze(r))),
    ...(ITEM_KINDS.has(row.resource_type) ? { item: Object.freeze({ type: row.resource_type, id: row.resource_id }) } : {}),
    perms: new Set(row.permissions), validFrom: ms(row.valid_from), validUntil: ms(row.valid_until),
    ipAllow: row.ip_allow ? [...row.ip_allow] : null,
    ...(row.playback_from ? { playbackFrom: ms(row.playback_from) } : {}),
    ...(row.playback_to ? { playbackTo: ms(row.playback_to) } : {}),
  };
  return Object.freeze({ kind: 'guest', ...(sessionId ? { sessionId } : {}), shareLink: Object.freeze(shareLink) });
}
