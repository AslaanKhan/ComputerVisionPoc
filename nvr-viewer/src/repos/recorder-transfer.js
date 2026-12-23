// Moving a recorder to another org (spec Phase 3, T7.7, the data part). In one system transaction the
// recorder goes to a site of the target org with its cameras, bookmarks, clips, evidence packs, settings
// backups and live-alert settings (a column of the recorder). The old org keeps none of it:
//   - its grants on the recorder or its cameras, and its guest links to them, their clips and packs, are
//     removed (they point at rows that are no longer its own);
//   - its views (shared and personal) lose those tiles, its tours those steps (a tour left with none is
//     removed); views are not moved: one view can mix recorders, and the target has its own.
// Secrets (the login and the settings backups) are encrypted with the org's key, so they are decrypted
// with the old key and encrypted with the new one BEFORE the transaction (PGlite has one connection; the
// key service uses its own transactions), checked to read back, and the transaction refuses (STALE) if
// any of them changed meanwhile. limit.recorders is checked in the target org; stored bytes move with the
// clips and packs (usage counters); both orgs get an audit row.
//
// Who may: an active member of the source org (rights from a grant do not count) holding recorders.manage
// on the recorder's site, signed in within the step-up window; and in the target org recorders.manage on
// the target site, or customers.manage in the source org (as an active member: any site of the customer,
// decision 2026-12-22), the target being the source org's own active customer org (an integrator hands a
// recorder to its customer) and the source org's plan having integrator.transfer (NOT_IN_PLAN, 403); or, for
// platform staff, platform.orgs.manage on the target org (no plan feature or parent needed).
//
// Not done here (needs the user's go-ahead, it touches the gateway and real recorders): issued device IDs,
// per-recorder ISUP keys and QR setup.
import { z } from 'zod';
import { can } from '../policy/can.js';
import { isFreshAuth, platformCan, staffCoversOrg } from '../policy/platform.js';
import { deny } from '../policy/decision.js';
import { featureDenyCode } from '../features/entitlements.js';
import { readKeyVersion } from '../crypto/envelope.js';
import { checkLimit } from '../tenancy/limits.js';
import { addStorage, removeStorage } from '../tenancy/usage.js';
import { TenancyError, fromDeny } from '../tenancy/errors.js';
import { NO_AUDIT } from '../tenancy/actor.js';
import { uuid } from '../tenancy/validate.js';
import { secretPlace } from './recorder-row.js';
import { CHANGE_PLACE, SNAPSHOT_PLACE } from './settings-backups.pg.js';
import * as SQL from './recorder-transfer-sql.js';

/** The plan feature a customer-side transfer needs in the source org (spec §6). */
export const TRANSFER_FEATURE = 'integrator.transfer';
const SETTINGS = Object.freeze([['changes', CHANGE_PLACE], ['snapshots', SNAPSHOT_PLACE]]);

const inputSchema = z.object({
  recorderId: z.string().regex(/^(?:[a-f0-9]{8}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/),
  toOrgId: uuid,
  toSiteId: uuid,
});

/**
 * @typedef {import('../tenancy/actor.js').Actor & { targetSnapshot: import('../policy/can.js').PolicySnapshot }} TransferActor
 *   snapshot: the source org's (the recorder's org); targetSnapshot: the same principal's in the target org
 */

/**
 * @param {{ sys: import('../db/tx.js').SystemDb, orgKeys: import('../crypto/org-keys.js').OrgKeys,
 *   audit?: import('../tenancy/actor.js').Audit, onMoved?: ((publicId: string) => void)|null }} deps
 *   sys: systemFor('src/repos/recorder-transfer.js'); onMoved: drop caches of the recorder (e.g. the
 *   recorders repository's 5 s read cache) once the move committed
 */
export function createRecorderTransfer({ sys, orgKeys, audit = NO_AUDIT, onMoved = null }) {
  if (sys === null || typeof sys !== 'object' || !orgKeys?.encryptField) throw new TypeError('the recorder transfer needs sys and orgKeys');
  const deps = { sys, orgKeys, audit };

  /**
   * @param {{ recorderId: string, toOrgId: string, toSiteId: string, actor: TransferActor }} input
   *   recorderId: the 8-hex public id (or the uuid)
   */
  async function transferRecorder({ actor, ...fields }) {
    const parsed = inputSchema.safeParse(fields);
    if (!parsed.success) throw new TenancyError('VALIDATION');
    const { recorderId, toOrgId, toSiteId } = parsed.data;
    const found = await readState(deps, recorderId, toOrgId);
    authorizeMove(actor, found, { toOrgId, toSiteId });
    const sealed = await reseal(orgKeys, found, toOrgId);
    const result = await sys.system('platform-console', (q) => moveInTx(q, deps, { found, sealed, toOrgId, toSiteId, actor }));
    onMoved?.(found.rec.public_id);
    return result;
  }

  return Object.freeze({ transferRecorder });
}

/** The recorder, its encrypted settings rows and the target org, read before anything is decided. */
async function readState({ sys }, recorderId, toOrgId) {
  return sys.system('platform-console', async (q) => {
    const rec = (await q.query(SQL.FIND_RECORDER, [recorderId])).rows[0];
    const target = (await q.query(SQL.TARGET_ORG, [toOrgId])).rows[0];
    if (!rec || !target) throw new TenancyError('NOT_FOUND');
    const settings = {};
    for (const [kind] of SETTINGS) settings[kind] = (await q.query(SQL.SETTINGS_ROWS[kind], [rec.id])).rows;
    return { rec, target, settings };
  });
}

/** Throws unless the actor may take the recorder out of its org and put it into the target site. */
function authorizeMove(actor, { rec, target }, { toOrgId, toSiteId }) {
  if (!actor?.principal || !actor.ctx || actor.snapshot?.org?.id !== rec.org_id) throw new TenancyError('NOT_FOUND');
  if (toOrgId === rec.org_id) throw new TenancyError('VALIDATION', { message: 'The recorder is already in that organisation.' });
  authorizeSource(actor, rec);
  const targetSnap = actor.targetSnapshot;
  if (targetSnap?.org?.id !== toOrgId) throw new TenancyError('NOT_FOUND');
  // Never into a suspended or deleting org, whoever moves it (its purge would take the recorder with it).
  if (target.status !== 'active') {
    throw new TenancyError('PERMISSION_DENIED', { message: 'That organisation is suspended or being deleted.' });
  }
  const staff = staffDecision(actor.principal, target, actor.ctx);
  if (staff.allow) return;
  if (target.parent_org_id !== rec.org_id) {
    // Staff who look after that org and only need to confirm it's them are asked to, not refused.
    if (staff.code === 'STEP_UP_REQUIRED') throw fromDeny(staff);
    throw new TenancyError('PERMISSION_DENIED', { message: 'A recorder can only be moved to one of your own customer organisations.' });
  }
  const off = featureDenyCode(actor.snapshot.entitlements?.get(TRANSFER_FEATURE));
  if (off) {
    throw new TenancyError(off, { status: deny(off).status, details: { feature: TRANSFER_FEATURE },
      message: 'Your plan does not include moving recorders to another organisation.' });
  }
  // The integrator's people who manage its customers may put it in any site of one (decision 2026-12-22):
  // they can already enter a customer with write access and add recorders there.
  const asIntegrator = integratorDecision(actor, rec.org_id);
  if (asIntegrator.allow) return;
  if (asIntegrator.code === 'STEP_UP_REQUIRED') throw fromDeny(asIntegrator);
  // Otherwise their own rights in the customer org: recorders.manage on the target site.
  const inTarget = can(actor.principal, 'recorders.manage', { type: 'site', orgId: toOrgId, siteId: toSiteId }, actor.ctx, targetSnap);
  if (!inTarget.allow) throw fromDeny(inTarget);
}

/**
 * Platform staff as the target side: platform.orgs.manage, and only for an org their scope covers (checked
 * first, so an org they do not look after is "not found", never "confirm it's you").
 * @param {import('../policy/can.js').Principal} principal
 * @param {{ id: string, parent_org_id: string|null }} org  a row of app.orgs
 * @param {{ now: number }} ctx
 * @returns {import('../policy/decision.js').Decision}
 */
export function staffDecision(principal, org, ctx) {
  if (!staffCoversOrg(principal.staff, { id: org.id, parentOrgId: org.parent_org_id })) return deny('NOT_FOUND');
  return platformCan(principal, 'platform.orgs.manage', ctx);
}

/**
 * customers.manage in the source org, held as an active member (rights from a grant do not count).
 * @param {TransferActor|import('../tenancy/actor.js').Actor} actor
 * @param {string} sourceOrgId
 * @returns {import('../policy/decision.js').Decision}
 */
export function integratorDecision(actor, sourceOrgId) {
  const m = actor.snapshot.membership;
  if (m?.status !== 'active' || m.userId !== actor.principal.userId) return deny('PERMISSION_DENIED');
  const withoutGrants = Object.freeze({ ...actor.snapshot, grants: Object.freeze([]) });
  return can(actor.principal, 'customers.manage', { type: 'org', orgId: sourceOrgId }, actor.ctx, withoutGrants);
}

/** The source side: an active member (not a grant holder) with recorders.manage on the recorder's site, fresh. */
function authorizeSource(actor, rec) {
  checkSourceRights(actor, rec);
  if (!isFreshAuth(actor.principal, actor.ctx.now)) throw fromDeny(deny('STEP_UP_REQUIRED'));
}

/**
 * The source side's rights without the step-up window (the transfer targets list asks this too).
 * @param {TransferActor|import('../tenancy/actor.js').Actor} actor
 * @param {{ org_id: string, site_id: string }} rec
 */
export function checkSourceRights(actor, rec) {
  // Only as oneself: rights a support session brings (staff entering, an integrator entering) do not count.
  if (actor.principal.support) throw new TenancyError('PERMISSION_DENIED');
  const site = { type: 'site', orgId: rec.org_id, siteId: rec.site_id };
  const source = can(actor.principal, 'recorders.manage', site, actor.ctx, actor.snapshot);
  if (!source.allow) throw fromDeny(source);
  const m = actor.snapshot.membership;
  const member = m?.status === 'active' && m.userId === actor.principal.userId;
  const withoutGrants = Object.freeze({ ...actor.snapshot, grants: Object.freeze([]) });
  const own = can(actor.principal, 'recorders.manage', site, actor.ctx, withoutGrants);
  if (!member || !own.allow) throw new TenancyError('PERMISSION_DENIED');
}

/** One secret under the new org's key, read back before it is used. */
async function resealOne(orgKeys, fromOrg, toOrg, place, blob) {
  const plain = await orgKeys.decryptField(fromOrg, place, blob);
  const next = await orgKeys.encryptField(toOrg, place, plain);
  const back = await orgKeys.decryptField(toOrg, place, next);
  if (!Buffer.from(back).equals(Buffer.from(plain))) throw new Error('A re-encrypted secret did not read back; nothing was moved.');
  return next;
}

/** Every secret of the recorder under the new org's key. */
async function reseal(orgKeys, { rec, settings }, toOrg) {
  const secret = rec.secret_ciphertext
    ? await resealOne(orgKeys, rec.org_id, toOrg, secretPlace(rec.id), rec.secret_ciphertext) : null;
  const rows = {};
  for (const [kind, placeOf] of SETTINGS) {
    rows[kind] = await Promise.all(settings[kind].map(async (r) => ({
      id: r.id, blob: await resealOne(orgKeys, rec.org_id, toOrg, placeOf(rec.id, r.id), r.blob),
    })));
  }
  return { secret, rows };
}

const sameBlob = (a, b) => (a === null || b === null ? a === b : Buffer.from(a).equals(Buffer.from(b)));

/** Refuses (STALE) when the recorder or its encrypted rows changed after they were re-encrypted. */
async function checkUnchanged(q, { rec, settings }) {
  const now = (await q.query(SQL.LOCK_RECORDER, [rec.id])).rows[0];
  // The site too: the move was allowed for the recorder where it was.
  if (!now || now.org_id !== rec.org_id || now.site_id !== rec.site_id || !sameBlob(now.secret_ciphertext, rec.secret_ciphertext)) {
    throw new TenancyError('STALE');
  }
  for (const [kind] of SETTINGS) {
    const locked = (await q.query(SQL.LOCK_SETTINGS[kind], [rec.id])).rows;
    const before = settings[kind];
    if (locked.length !== before.length || locked.some((r, i) => r.id !== before[i].id || !sameBlob(r.blob, before[i].blob))) {
      throw new TenancyError('STALE');
    }
  }
}

/** The move itself, inside the system transaction. */
async function moveInTx(q, { audit }, { found, sealed, toOrgId, toSiteId, actor }) {
  const { rec } = found;
  await checkUnchanged(q, found);
  // The target org as it was when the move was allowed: still active, still under the same parent.
  const org = (await q.query(SQL.LOCK_TARGET_ORG, [toOrgId])).rows[0];
  if (!org || org.status !== 'active' || org.parent_org_id !== found.target.parent_org_id) throw new TenancyError('STALE');
  if ((await q.query(SQL.TARGET_SITE, [toOrgId, toSiteId])).rows.length === 0) throw new TenancyError('NOT_FOUND');
  await checkLimit(q, { orgId: toOrgId, key: 'limit.recorders', entitlements: actor.targetSnapshot.entitlements });
  const removed = await removeOldOrgLinks(q, rec);
  const bytes = Number((await q.query(SQL.STORED_BYTES, [rec.org_id, rec.id, rec.public_id])).rows[0].bytes);
  const counts = (await q.query(SQL.MOVE, [rec.id, rec.public_id, rec.org_id, toOrgId, toSiteId,
    sealed.secret, sealed.secret ? readKeyVersion(sealed.secret) : null])).rows[0];
  if (Number(counts.recorders) !== 1) throw new TenancyError('STALE');
  for (const [kind] of SETTINGS) {
    for (const r of sealed.rows[kind]) await q.query(SQL.RESEAL[kind], [rec.id, r.id, r.blob]);
  }
  if (bytes > 0) {
    await removeStorage(q, { orgId: rec.org_id, bytes });
    await addStorage(q, { orgId: toOrgId, bytes });
  }
  const lists = await clearOldOrgLists(q, rec);
  const result = summaryOf(rec, { toOrgId, toSiteId, counts, removed: { ...removed, tours: lists.toursRemoved }, lists });
  await auditBoth(q, audit, actor, result);
  return result;
}

/** The old org's grants and guest links on what moves. */
async function removeOldOrgLinks(q, rec) {
  const shareLinks = (await q.query(SQL.DELETE_LINKS, [rec.org_id, rec.id, rec.public_id])).rowCount;
  const grants = (await q.query(SQL.DELETE_GRANTS, [rec.org_id, rec.id])).rowCount;
  return { grants, shareLinks };
}

/** The old org's views and tours without the recorder; their list versions move on when they changed. */
async function clearOldOrgLists(q, rec) {
  const views = (await q.query(SQL.CLEAR_TILES, [rec.org_id, rec.public_id])).rows.map((r) => r.id);
  const tours = (await q.query(SQL.CLEAR_STEPS, [rec.org_id, rec.public_id])).rows.map((r) => r.id);
  const toursRemoved = tours.length ? (await q.query(SQL.DROP_EMPTY_TOURS, [rec.org_id, tours])).rowCount : 0;
  if (views.length) await q.query(SQL.BUMP_LIST, [rec.org_id, 'views']);
  if (tours.length) await q.query(SQL.BUMP_LIST, [rec.org_id, 'tours']);
  return { viewsChanged: views.length, toursChanged: tours.length, toursRemoved };
}

function summaryOf(rec, { toOrgId, toSiteId, counts, removed, lists }) {
  return Object.freeze({
    recorderId: rec.public_id, fromOrgId: rec.org_id, toOrgId, toSiteId,
    moved: Object.freeze({
      cameras: Number(counts.cameras), bookmarks: Number(counts.bookmarks), clips: Number(counts.clips),
      evidence: Number(counts.evidence), settingsChanges: Number(counts.settings_changes),
      settingsSnapshots: Number(counts.settings_snapshots),
    }),
    removed: Object.freeze(removed),
    viewsChanged: lists.viewsChanged, toursChanged: lists.toursChanged,
  });
}

/** One audit row in each org, in the move's transaction. */
async function auditBoth(q, audit, actor, result) {
  const common = { action: 'recorder.transfer', outcome: 'success', resourceType: 'recorder', resourceId: result.recorderId,
    principal: actor.principal, requestId: actor.ctx.requestId ?? null };
  await audit.write({ ...common, orgId: result.fromOrgId,
    details: { direction: 'out', toOrgId: result.toOrgId, moved: result.moved, removed: result.removed } }, q);
  await audit.write({ ...common, orgId: result.toOrgId,
    details: { direction: 'in', fromOrgId: result.fromOrgId, toSiteId: result.toSiteId, moved: result.moved } }, q);
}
