// A stand-in for the org API (user-management spec §8.5, §12.2, §12.3), for UI tests only. It never
// ships: nothing under public/ imports it. It answers the capability document, orgs, members,
// invitations, roles, the permission catalogue and the audit log, and passes everything else to the
// identity mock (mock-auth-server.js) it wraps. Every answer carries X-Nvr-Policy.
//
// Assumed where the spec gives no shape (listed in the UI lane's report):
// - POST invitations / resend answer { id, email, …, emailed: boolean, link?: string };
// - POST /api/orgs/:org/members/:userId/reset-link answers { link, expiresAt } (identity's issueResetLink);
// - roles carry updatedAt, sent back in If-Match on PATCH (409 STALE when it moved on);
// - /api/permissions items carry the server's description.

import { fail, invalid, ok, schemaInvalid } from './mock-envelope.js';
import { tenancyHandlers, tenancyState } from './mock-org-tenancy.js';
import { orgSupportHandlers, orgSupportState } from './mock-org-support.js';
import { sharingHandlers, sharingState } from './mock-org-sharing.js';
import { accessHandlers, invitationAccess } from './mock-org-access.js';
import { linksHandlers, linksState } from './mock-org-links.js';
import { platformHandlers, platformState } from './mock-platform.js';
import { extraHandlers, extraState } from './mock-org-extras.js';
import { INTEGRATOR, customerHandlers, customersState, integratorCaps } from './mock-org-customers.js';
import { transferHandlers, transferState } from './mock-org-transfer.js';
import { permissionCatalogue } from '../../src/web/permission-routes.js';
import { serverOffFeatures } from '../../src/features/server-off.js';
import { FEATURES } from '../../src/features/catalogue.js';
import { ORG_ROLES } from '../../src/policy/roles.js';

// The org permissions as GET /api/permissions gives them to a business org (src/web/permission-routes.js), by
// the server's own function so the two cannot drift: the AI lab's permission is left out (platform-only, and
// off on a deployed server); `entitled` is false for the features this org's plan leaves out.
const FEATURES_ON = new Set(Object.keys(FEATURES).filter((k) => !['live.talk', 'api.keys', 'integrator.customers'].includes(k)));
export const PERMISSIONS = Object.freeze(permissionCatalogue(
  { org: { kind: 'business' }, entitlements: new Map([...FEATURES_ON].map((k) => [k, { enabled: true }])) },
  { offHere: serverOffFeatures({}) },
));
const ALL = PERMISSIONS.filter((p) => p.entitled).map((p) => p.key);
const VIEWER = ['recorders.read', 'live.view', 'live.hd', 'live.lowLatency', 'live.audio', 'playback.view', 'previews.view',
  'events.view', 'exports.read', 'bookmarks.read', 'views.read', 'alerts.view'];

const builtin = (id, key, name, permissions) => ({ id, key, name, builtin: true, permissions, updatedAt: '2026-12-01T00:00:00.000Z' });
const ROLES = [
  // As the server's built-ins: every permission, those of features the plan leaves out included.
  builtin('r-owner', 'owner', 'Owner', [...ORG_ROLES.owner.perms]),
  builtin('r-admin', 'admin', 'Admin', [...ORG_ROLES.admin.perms]),
  builtin('r-viewer', 'viewer', 'Viewer', VIEWER),
];

/** A role's name and description as src/tenancy/roles.js checks them (1–60, at most 300), as issues. */
function roleIssues({ name, description }, { creating }) {
  const n = String(name ?? '').trim();
  const issues = [];
  if ((creating || name !== undefined) && !n) issues.push({ path: 'name', message: 'This is required.' });
  if (n.length > 60) issues.push({ path: 'name', message: 'Use at most 60 characters.' });
  if (String(description ?? '').trim().length > 300) issues.push({ path: 'description', message: 'Use at most 300 characters.' });
  return issues;
}

const member = (id, name, email, roleId, extra = {}) => ({
  user: { id, name, email }, role: ROLES.find((r) => r.id === roleId) ? { id: roleId, name: ROLES.find((r) => r.id === roleId).name } : null,
  groups: [], status: 'active', joinedAt: '2026-11-02T09:00:00.000Z', mfa: true, lastActiveAt: '2026-12-22T09:30:00.000Z', ...extra,
});

function auditItems(count) {
  const actions = ['member.invited', 'role.updated', 'settings.write', 'recorder.added', 'auth.sign_in'];
  return Array.from({ length: count }, (_, i) => ({
    id: `ev${i}`,
    at: new Date(Date.parse('2026-12-22T10:00:00Z') - i * 3_600_000).toISOString(),
    actor: i % 7 === 3 ? { kind: 'staff', label: 'Sam (Support)' } : { kind: 'user', label: 'Ana Khan' },
    action: actions[i % actions.length],
    outcome: i % 9 === 4 ? 'failure' : 'success',
    resource: i % 2 ? { type: 'recorder', id: 'a1b2c3d4', name: 'Front gate NVR' } : { type: 'org', id: 'o1', name: 'Acme' },
    ip: '203.0.113.5',
    details: { note: `Event ${i}` },
  }));
}

/**
 * @param {{ auth: { fetch: Function }, orgPerms?: string[], platformPerms?: string[], support?: object|null, features?: Record<string, boolean>,
 *   emailed?: boolean, policy?: string, extraRoles?: string[] }} opts  extraRoles: more built-in roles, by key
 */
export function createMockOrgServer({ auth, orgPerms = ALL, platformPerms = [], support = null, features = {}, emailed = false, policy = 'p1', noOrg = false, extraRoles = [] } = {}) {
  const state = {
    policy,
    noOrg, // signed in, but in no organisation (only shares): /api/me says capabilities: null
    activeOrg: noOrg ? null : 'o1',
    orgs: { o1: { id: 'o1', name: 'Acme', kind: 'business', plan: 'business', status: 'active' },
      o2: { id: 'o2', name: 'SecureCo', kind: 'integrator', plan: 'integrator', status: 'active' },
      o3: { id: 'o3', name: 'Beta Stores', kind: 'business', plan: 'pro', status: 'active' } },
    orgPerms: [...orgPerms],
    support,
    roles: [...ROLES.map((r) => ({ ...r })), ...extraRoles.map((k) => builtin(`r-${k}`, k, ORG_ROLES[k].name, [...ORG_ROLES[k].perms]))],
    members: [
      member('u-ana@example.com', 'Ana Khan', 'ana@example.com', 'r-owner'),
      member('u2', 'Ravi Mehta', 'ravi@acme.test', 'r-admin', { mfa: false, groups: [{ id: 'g1', name: 'Managers' }] }),
      member('u3', 'Priya Shah', 'priya.shah.long.address@acme-security-services.test', 'r-viewer', { lastActiveAt: null }),
    ],
    invitations: [{ id: 'i1', email: 'new@acme.test', role: { id: 'r-viewer', name: 'Viewer' }, createdAt: '2026-12-21T08:00:00.000Z', expiresAt: '2026-12-28T08:00:00.000Z' }],
    audit: auditItems(57),
    nextId: 1,
    ...tenancyState(),
    ...platformState(),
    ...orgSupportState(),
    ...sharingState(),
    ...linksState(),
    ...extraState(),
    ...customersState(),
    ...transferState(),
    platformPerms: [...platformPerms],
  };
  const log = [];

  const capabilities = () => ({
    version: state.policy, mode: state.support ? state.support.mode : 'member',
    user: { id: 'u-ana@example.com', name: 'Ana Khan', email: 'ana@example.com', mfa: true },
    org: state.orgs[state.activeOrg], support: state.support,
    features: { 'live.view': true, 'live.ptz': true, 'live.audio': true, 'live.clips': true, 'live.replay': true, 'live.popout': true,
      'live.shareQr': true, 'recordings.playback': true, 'recordings.export': true, 'recordings.bookmarks': true, 'recordings.evidence': true,
      'audit.log': true, 'audit.export': true, 'roles.custom': true, 'members.invite': true, 'live.talk': false,
      'org.sites': true, 'members.groups': true, 'support.approvalRequired': true,
      'sharing.grants': true, 'sharing.schedules': true, 'sharing.ipAllowlist': true, 'sharing.crossOrg': true, 'sharing.guestLinks': true,
      'live.views': true, 'live.tours': true, ...(state.activeOrg === INTEGRATOR ? integratorCaps().features : {}), ...features },
    featureWhyOff: { 'live.talk': 'NOT_IN_PLAN' },
    limits: state.activeOrg === INTEGRATOR ? { ...integratorCaps().limits, ...(state.customerMax === undefined ? {} : { 'limit.customerOrgs': { max: state.customerMax } }) }
      : { 'limit.members': { max: 25 }, 'limit.guestLinks': { max: state.guestLinkMax ?? 10 }, 'limit.guestLinkDays': { max: 30 } },
    orgPerms: state.orgPerms, platformPerms: state.platformPerms, recorderPerms: {}, cameraPerms: {}, visible: null,
    constraints: { playbackMaxDays: null, until: null },
    ...(state.guestCaps ?? {}), // a guest link's document (mode 'guest'), when a test sets one
  });
  const myOrgs = () => [
    { id: 'o1', name: 'Acme', kind: 'business', role: 'Owner', isActive: state.activeOrg === 'o1' },
    { id: 'o2', name: 'SecureCo', kind: 'integrator', role: 'Admin', isActive: state.activeOrg === 'o2' },
  ];
  const findRole = (id) => state.roles.find((r) => r.id === id);
  const invitationAnswer = (inv) => ({ ...inv, emailed, ...(emailed ? {} : { link: `http://nvr.test/#/invite?token=invite_token_${inv.id}_0123456789` }) });

  const NOT_AN_INTEGRATOR = fail(409, 'NOT_AN_INTEGRATOR', 'Only an integrator has customer orgs.');
  const handlers = [
    ['GET', /^api\/me\/capabilities$/, () => (state.noOrg ? fail(404, 'NOT_FOUND', 'Not found.') : ok(capabilities()))],
    ['PUT', /^api\/me\/active-org$/, (m, { orgId }) => {
      if (!state.orgs[orgId]) return fail(404, 'NOT_FOUND', 'Not found.');
      state.activeOrg = orgId;
      return ok({ capabilities: capabilities() });
    }],
    ['GET', /^api\/me\/shared$/, () => ok({ items: [{ org: { id: 'o3', name: 'Beta Stores' }, recorders: [{ id: 'b1', name: 'Shop floor', cameras: [1] }] }] })],
    // integrators.js: only an integrator enters customers (409); a customer not its own is NOT_FOUND.
    // The customer list, creating one, its features and the fleet: mock-org-customers.js.
    ['POST', /^api\/orgs\/(o\d+)\/children\/(o\d+)\/enter$/, (m, body) => {
      if (m[1] !== INTEGRATOR) return NOT_AN_INTEGRATOR;
      if (!state.customerIds.includes(m[2])) return fail(404, 'NOT_FOUND', 'Not found.');
      if (String(body?.reason ?? '').trim().length < 10) return schemaInvalid([{ path: 'reason', message: 'Use at least 10 characters.' }]);
      if (state.support) return fail(409, 'SUPPORT_SESSION_ACTIVE', 'Leave the current organisation first.');
      state.support = { id: 'ss-int', mode: 'enter', via: 'integrator', staffName: 'Ana Khan', expiresAt: new Date(Date.now() + 3_600_000).toISOString(), writeAllowed: false };
      state.activeOrg = m[2];
      return ok({ session: { id: 'ss-int', orgId: m[2], mode: 'enter', via: 'integrator' } }, 201);
    }],
    ['GET', /^api\/orgs\/o\d\/members$/, () => ok({ items: state.members, nextCursor: null })],
    ['PATCH', /^api\/orgs\/o\d\/members\/([^/]+)$/, (m, body) => {
      const target = state.members.find((x) => x.user.id === decodeURIComponent(m[1]));
      if (!target) return fail(404, 'NOT_FOUND', 'Not found.');
      if (body.roleId) { const r = findRole(body.roleId); target.role = { id: r.id, name: r.name }; }
      if (body.status) target.status = body.status;
      return ok(target);
    }],
    ['DELETE', /^api\/orgs\/o\d\/members\/([^/]+)$/, (m) => { state.members = state.members.filter((x) => x.user.id !== decodeURIComponent(m[1])); return { status: 204, body: null }; }],
    ['POST', /^api\/orgs\/o\d\/members\/([^/]+)\/reset-link$/, () => ok({ link: 'http://nvr.test/#/reset?token=reset_token_from_admin_0123456789', expiresAt: Date.parse('2026-12-23T10:00:00Z') })],
    ['GET', /^api\/orgs\/o\d\/invitations$/, () => ok({ items: state.invitations, nextCursor: null })],
    ['POST', /^api\/orgs\/o\d\/invitations$/, (m, { email, roleId, groupIds = [], access }) => {
      // invitations.js createSchema: every field's issue at once; then a role not in the org (no field).
      const issues = [
        ...(/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(email ?? '').trim()) ? [] : [{ path: 'email', message: email ? 'Type a valid email address.' : 'This is required.' }]),
        ...(roleId || access ? [] : [{ path: 'roleId', message: 'This is required.' }]),
      ];
      if (issues.length) return schemaInvalid(issues);
      const r = roleId ? findRole(roleId) : { id: 'r-places_only', name: ORG_ROLES.places_only.name };
      if (!r) return fail(400, 'VALIDATION', 'That role does not exist here.');
      const groups = groupIds.map((id) => state.groups.find((g) => g.id === id)).filter(Boolean).map((g) => ({ id: g.id, name: g.name }));
      const inv = { id: `i${++state.nextId}`, email, role: { id: r.id, name: r.name }, groups, ...(access ? { access: invitationAccess(state, access) } : {}), createdAt: '2026-12-22T10:00:00.000Z', expiresAt: '2026-12-29T10:00:00.000Z' };
      state.invitations = [...state.invitations, inv];
      return ok(invitationAnswer(inv), 201);
    }],
    ['POST', /^api\/orgs\/o\d\/invitations\/([^/]+)\/resend$/, (m) => ok(invitationAnswer(state.invitations.find((i) => i.id === m[1])))],
    ['DELETE', /^api\/orgs\/o\d\/invitations\/([^/]+)$/, (m) => { state.invitations = state.invitations.filter((i) => i.id !== m[1]); return { status: 204, body: null }; }],
    ['GET', /^api\/orgs\/o\d\/usage$/, () => (state.usageFails ? fail(503, 'UNAVAILABLE', 'Try again.') : ok({ used: { 'limit.members': state.members.length, 'limit.guestLinks': 1 } }))],
    ['GET', /^api\/orgs\/o\d\/roles$/, () => ok({ items: state.roles })],
    ['POST', /^api\/orgs\/o\d\/roles$/, (m, body) => {
      const issues = roleIssues(body, { creating: true });
      if (issues.length) return invalid(issues);
      const role = { id: `r${++state.nextId}`, name: body.name, description: body.description ?? '', builtin: false, permissions: body.permissions, updatedAt: new Date(1_800_000_000_000 + state.nextId).toISOString() };
      state.roles = [...state.roles, role];
      return ok(role, 201);
    }],
    ['PATCH', /^api\/orgs\/o\d\/roles\/([^/]+)$/, (m, body, init) => {
      const role = findRole(m[1]);
      if (!role) return fail(404, 'NOT_FOUND', 'Not found.');
      if (role.builtin) return fail(403, 'BUILTIN_ROLE', 'Built-in roles cannot be changed. Copy it into a custom role instead.');
      if (init.headers?.['If-Match'] !== role.updatedAt) return fail(409, 'STALE', 'This role was changed by someone else.');
      const issues = roleIssues(body, { creating: false });
      if (issues.length) return invalid(issues);
      Object.assign(role, body, { updatedAt: new Date(1_800_000_000_000 + ++state.nextId).toISOString() });
      return ok(role);
    }],
    ['DELETE', /^api\/orgs\/o\d\/roles\/([^/]+)$/, (m) => {
      const inUse = state.members.filter((x) => x.role?.id === m[1]).length;
      if (inUse) return fail(409, 'ROLE_IN_USE', 'This role is in use.', { members: inUse, grants: 0, invitations: 0 });
      state.roles = state.roles.filter((r) => r.id !== m[1]);
      return { status: 204, body: null };
    }],
    ['GET', /^api\/permissions$/, () => ok(PERMISSIONS)],
    ['GET', /^api\/orgs\/o\d\/audit$/, (m, b, init, query) => {
      const start = Number(query.get('cursor') ?? 0);
      const action = query.get('action');
      const items = state.audit.filter((e) => !action || e.action.startsWith(action));
      const page = items.slice(start, start + 25);
      return ok({ items: page, nextCursor: start + 25 < items.length ? String(start + 25) : null });
    }],
    // support-routes.js answers the session (support-sessions.js toView) with write on.
    ['POST', /^api\/platform\/support-sessions\/([^/]+)\/elevate$/, (m, body) => {
      state.support = { ...state.support, writeAllowed: true };
      state.policy += '+';
      return ok({ id: m[1], staffUserId: 'u-ana@example.com', orgId: state.activeOrg, mode: state.support.mode ?? 'enter', targetUserId: null,
        reason: 'Support', ticketRef: null, writeAllowed: true, writeElevatedAt: '2026-12-22T10:05:00.000Z', approvalRequestId: body?.approvalRequestId ?? null,
        breakGlass: false, startedAt: '2026-12-22T10:00:00.000Z', expiresAt: state.support.expiresAt ?? null, endedAt: null, endedReason: null,
        via: state.support.via ?? 'platform' });
    }],
    ['POST', /^api\/platform\/support-sessions\/([^/]+)\/end$/, (m) => {
      state.support = null;
      state.supportSessions = state.supportSessions.map((x) => (x.id === m[1] ? { ...x, endedAt: '2026-12-22T10:05:00.000Z', endedReason: x.staffUserId === 'u-ana@example.com' ? 'ended' : 'revoked_by_platform' } : x));
      return ok({});
    }],
    ...tenancyHandlers(state),
    ...extraHandlers(state), // before platformHandlers: its PATCH of an org also moves it (parentId)
    ...platformHandlers(state),
    ...orgSupportHandlers(state),
    ...sharingHandlers(state),
    ...accessHandlers(state),
    ...linksHandlers(state),
    ...customerHandlers(state),
    ...transferHandlers(state),
  ];

  async function fetchImpl(url, init = {}) {
    const { pathname, searchParams } = new URL(url, 'http://nvr.test/');
    const path = pathname.replace(/^\//, '');
    const method = init.method ?? 'GET';
    const body = init.body ? JSON.parse(init.body) : {};
    const hit = handlers.find(([m, re]) => m === method && re.test(path));
    if (!hit) {
      const res = await auth.fetch(url, init);
      if (path !== 'api/me' || !res.ok) return withPolicy(res);
      const json = await res.json();
      const mine = state.noOrg ? { orgs: [], activeOrgId: null, capabilities: null } : { orgs: myOrgs(), capabilities: capabilities() };
      return withPolicy(new Response(JSON.stringify({ ...json, data: { ...json.data, ...mine } }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    }
    const inOrg = init.headers?.['X-Nvr-Org'];
    log.push({ method, path, body, ifMatch: init.headers?.['If-Match'], ...(inOrg === undefined ? {} : { org: inOrg }),
      ...(searchParams.size ? { query: searchParams.toString() } : {}) });
    const answer = hit[2](hit[1].exec(path), body, init, searchParams);
    return withPolicy(new Response(answer.body === null ? null : JSON.stringify(answer.body), { status: answer.status, headers: { 'Content-Type': 'application/json' } }));
  }

  function withPolicy(res) {
    const headers = new Headers(res.headers);
    headers.set('X-Nvr-Policy', state.policy);
    return new Response(res.body, { status: res.status, headers });
  }

  return { fetch: fetchImpl, state, log };
}
