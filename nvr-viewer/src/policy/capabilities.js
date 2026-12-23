// The capability document (spec §8.5, T3.14): "what can I use here", for the UI to hide what it may not
// use. The server always decides with can(); this document is built FROM can(), node by node, so the two
// can never disagree. Pure: the web layer (GET /api/me/capabilities, PUT /api/me/active-org) passes the
// principal, the snapshot with its versions, the clock and the display fields.
//
// A permission counts as held when can() allows it, or asks only for a fresh sign-in (STEP_UP_REQUIRED):
// the control is shown and the server asks for the step-up when it is used. Permissions masked by a
// read-only support session, or behind a feature that is off, are not held.
//
// X-Nvr-Policy: policyVersion(versions), a short hash of the versions the snapshot was built from. The
// web layer sets it on every response (cache.getBuilt gives the versions); the UI reloads the document
// when it changes.

import { createHash } from 'node:crypto';
import { can, supportWrites } from './can.js';
import { ORG_PERMISSION_KEYS, PLATFORM_PERMISSION_KEYS } from './permissions.js';
import { supportSessionFor } from './rights.js';
import { orgIpCode, toMs } from './constraints.js';
import { nextScheduleStart } from './schedule.js';
import { FEATURES, FEATURE_KEYS } from '../features/catalogue.js';
import { featureDenyCode } from '../features/entitlements.js';

export const POLICY_HEADER = 'X-Nvr-Policy';
const DAY_MS = 86400e3;

const hash = (text) => createHash('sha256').update(text).digest('hex').slice(0, 16);

/**
 * The X-Nvr-Policy value: the same for the same versions, whatever the order of the org keys.
 * @param {import('./snapshot-build.js').SnapshotVersions} versions
 * @returns {string}  16 hex characters
 */
export function policyVersion(versions) {
  const orgs = Object.keys(versions.orgs ?? {}).sort().map((id) => [id, versions.orgs[id]]);
  return hash(JSON.stringify({ orgs, platform: versions.platform ?? null, user: versions.user ?? null }));
}

/**
 * The X-Nvr-Policy value in JSON mode or with auth off: the legacy snapshot changes only with the server
 * flags, so the value is a hash of the features that are on.
 * @param {import('./can.js').PolicySnapshot} snap
 * @returns {string}
 */
export function legacyPolicyVersion(snap) {
  const on = [...snap.entitlements].filter(([, e]) => e.enabled).map(([key]) => key).sort();
  return hash(`legacy:${on.join(',')}`);
}

/**
 * @typedef {{ id: string, name?: string|null, email?: string|null, mfa?: boolean }} UserInfo
 * @typedef {{
 *   version: string, mode: 'legacy'|'member'|'enter'|'impersonate'|'guest'|'apiKey',
 *   user: { id: string, name: string|null, email: string|null, mfa: boolean } | null,
 *   org: { id: string, name: string|null, kind: string, plan: string, status: string },
 *   support: { id: string, mode: 'enter'|'impersonate', via: 'platform'|'integrator', staffName: string|null, expiresAt: string,
 *     writeAllowed: boolean, breakGlass: boolean } | null,  id: the support session, for its elevate and end routes;
 *     breakGlass: an emergency entry (§11.6), the banner is red
 *   breakGlass?: { at: string, staffName: string, endedAt: string|null },  only for the org's own people, after
 *     a break-glass entry into their org (src/platform/break-glass-notice.js)
 *   features: Record<string, boolean>, featureWhyOff: Record<string, string>,
 *   limits: Record<string, { max: number|null, used?: number }>,
 *   orgPerms: string[], platformPerms: string[],
 *   recorderPerms: Record<string, string[]>, cameraPerms: Record<string, string[]>,
 *   visible: { recorders: string[] } | null,
 *   constraints: { playbackMaxDays: number|null, until: number|null, playbackOpen: string[] },
 *   blocked?: 'IP_NOT_ALLOWED',  only when the org refuses this request outright (its IP list)
 * }} CapabilityDocument
 *   platformPerms: an addition to §8.5 (the platform permissions usable here; [] for everyone but staff).
 *   visible: null when everything is visible. until: ms since the epoch.
 */

/**
 * @param {{
 *   principal: import('./can.js').Principal, snap: import('./can.js').PolicySnapshot,
 *   ctx: import('./can.js').PolicyContext, versions?: import('./snapshot-build.js').SnapshotVersions,
 *   user?: UserInfo|null, orgName?: string|null, staffName?: string|null, usage?: Record<string, number>,
 *   breakGlassNotice?: { at: string, staffName: string, endedAt: string|null }|null,
 * }} input  versions: required except for the legacy principal; user: the person the UI shows as "you" (for
 *   an impersonation, the target); usage: current counts for limits (e.g. { 'limit.recorders': 3 }).
 * @returns {CapabilityDocument}
 */
export function buildCapabilities({ principal, snap, ctx, versions, user = null, orgName = null, staffName = null,
  usage = {}, breakGlassNotice = null }) {
  const legacy = principal.kind === 'legacy';
  if (!legacy && !versions) throw new TypeError('capabilities: the snapshot versions are required');
  const session = legacy ? null : supportSessionFor(principal, ctx, snap);
  const rights = collectRights(principal, snap, ctx);
  return {
    version: legacy ? legacyPolicyVersion(snap) : policyVersion(versions),
    mode: legacy ? 'legacy' : session?.mode ?? (principal.kind === 'user' ? 'member' : principal.kind),
    user: user ? { id: user.id, name: user.name ?? null, email: user.email ?? null, mfa: user.mfa === true } : null,
    org: { id: snap.org.id, name: orgName ?? snap.org.name ?? null, kind: snap.org.kind, plan: snap.org.planKey,
      status: snap.org.status },
    support: session ? { id: session.id, mode: session.mode, via: session.via ?? 'platform', staffName, expiresAt: new Date(session.expiresAt).toISOString(),
      writeAllowed: supportWrites(principal), breakGlass: session.breakGlass === true } : null,
    // The org's own people are told of a break-glass entry; staff in a session are not (they see the banner).
    ...(breakGlassNotice && !principal.support && principal.kind === 'user' ? { breakGlass: breakGlassNotice } : {}),
    ...featureParts(snap, usage),
    orgPerms: rights.orgPerms,
    platformPerms: PLATFORM_PERMISSION_KEYS.filter((p) => rights.held(p, null)),
    recorderPerms: rights.recorderPerms,
    cameraPerms: rights.cameraPerms,
    visible: rights.visible,
    constraints: { ...constraintsOf(rights.allows, snap, ctx.now, legacy), playbackOpen: rights.playbackOpen },
    ...blockedPart(principal, snap, ctx, legacy),
  };
}

/**
 * Why nothing is allowed here, when the whole org refuses this request: today only the org's IP list
 * (IP_NOT_ALLOWED; platform staff in a support session are not held to it, as evaluateSource says).
 * Absent otherwise, so the UI can say it in plain words instead of showing empty pages.
 */
function blockedPart(principal, snap, ctx, legacy) {
  if (legacy || principal.support) return {};
  const code = orgIpCode(snap.org, ctx.ip);
  return code ? { blocked: code } : {};
}

// Switches on/off with the reason, and limits. Platform-only features are left out for any org but the
// platform org: customers never learn that the AI lab or the internal tools exist.
function featureParts(snap, usage) {
  const features = {};
  const featureWhyOff = {};
  const limits = {};
  for (const key of FEATURE_KEYS) {
    const e = snap.entitlements.get(key);
    if (!e || e.source === 'platformOnly') continue;
    if (FEATURES[key].kind === 'limit') {
      const max = e.enabled ? e.limit : 0;
      limits[key] = Number.isFinite(usage[key]) ? { max, used: usage[key] } : { max };
      continue;
    }
    features[key] = e.enabled;
    if (!e.enabled) featureWhyOff[key] = featureDenyCode(e);
  }
  return { features, featureWhyOff, limits };
}

// The permissions held on the org node, then the extras on each recorder and each camera. Every allow is
// kept for the constraints.
function collectRights(principal, snap, ctx) {
  const allows = [];
  const held = (perm, ref) => {
    const d = can(principal, perm, ref, ctx, snap);
    if (d.allow) allows.push({ perm, ref, d });
    return d.allow || d.code === 'STEP_UP_REQUIRED';
  };
  const orgId = snap.org.id;
  const orgPerms = ORG_PERMISSION_KEYS.filter((p) => held(p, { type: 'org', orgId }));
  const onOrg = new Set(orgPerms);
  const recorders = snap.tree?.recorders ?? [];
  const cameras = snap.tree?.cameras ?? [];
  const recorderPerms = {};
  const cameraPerms = {};
  const visible = new Set();
  const byId = new Map();
  for (const r of recorders) {
    const nvrId = r.publicId ?? r.id;
    const extra = ORG_PERMISSION_KEYS.filter((p) => !onOrg.has(p) && held(p, { type: 'recorder', orgId, recorderId: r.id }));
    byId.set(r.id, { nvrId, perms: new Set([...onOrg, ...extra]) });
    if (extra.length) { recorderPerms[nvrId] = extra; visible.add(nvrId); }
  }
  for (const c of cameras) {
    const rec = byId.get(c.recorderId);
    const extra = ORG_PERMISSION_KEYS.filter((p) => !rec.perms.has(p) && held(p, { type: 'camera', orgId, cameraId: c.id }));
    if (extra.length) { cameraPerms[`${rec.nvrId}:${c.cameraNo}`] = extra; visible.add(rec.nvrId); }
  }
  const everything = principal.kind === 'legacy' || onOrg.has('recorders.read');
  // Recorders whose every recording they may play, from a right on that recorder (one held on the whole org
  // is in orgPerms, and playbackMaxDays is then its limit). A more generous right elsewhere never counts here.
  const playbackOpen = recorders.map((r) => [r.publicId ?? r.id, r.id])
    .filter(([nvrId]) => recorderPerms[nvrId]?.includes('playback.view'))
    .filter(([, recorderId]) => allows.some(({ perm, ref, d }) => perm === 'playback.view' && ref?.recorderId === recorderId && d.obligations.playbackFrom === null && d.obligations.playbackTo === undefined))
    .map(([nvrId]) => nvrId);
  return { orgPerms, recorderPerms, cameraPerms, allows, held, playbackOpen,
    visible: everything ? null : { recorders: recorders.map((r) => r.publicId ?? r.id).filter((id) => visible.has(id)) } };
}

// playbackMaxDays: the most generous playback the principal has anywhere (null: no cap). until: the next
// moment the document changes by itself: a right lapsing (a validity end, a schedule window closing, the
// support session ending) or a grant of theirs starting: its valid_from, or the next opening of its schedule
// (so a night-shift grant shows up at 22:00 without waiting for another reload).
function grantStarts(g, now) {
  const from = toMs(g.validFrom);
  const until = g.validUntil === null || g.validUntil === undefined ? Infinity : toMs(g.validUntil);
  const starts = Number.isFinite(from) && from > now ? [from] : [];
  if (g.schedule) {
    const opens = nextScheduleStart(g.schedule, Math.max(now, Number.isFinite(from) ? from : now));
    if (opens !== null && opens < until) starts.push(opens);
  }
  return starts;
}

function constraintsOf(allows, snap, now, legacy) {
  if (legacy) return { playbackMaxDays: null, until: null };
  const playback = allows.filter((a) => a.perm === 'playback.view').map((a) => a.d.obligations.playbackFrom);
  const playbackMaxDays = playback.length === 0 ? 0
    : playback.includes(null) ? null : Math.round((now - Math.min(...playback)) / DAY_MS);
  const lapses = allows.map((a) => a.d.obligations.until).filter((u) => u !== null);
  const starts = (snap.grants ?? []).filter((g) => !g.revokedAt).flatMap((g) => grantStarts(g, now));
  const next = [...lapses, ...starts];
  return { playbackMaxDays, until: next.length ? Math.min(...next) : null };
}
