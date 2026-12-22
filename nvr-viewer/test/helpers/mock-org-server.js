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

import { fail, invalid, ok } from './mock-envelope.js';
import { tenancyHandlers, tenancyState } from './mock-org-tenancy.js';
import { orgSupportHandlers, orgSupportState } from './mock-org-support.js';
import { sharingHandlers, sharingState } from './mock-org-sharing.js';
import { linksHandlers, linksState } from './mock-org-links.js';
import { platformHandlers, platformState } from './mock-platform.js';
import { extraHandlers, extraState } from './mock-org-extras.js';

// [key, level, feature, write, sensitive, description] — spec §7.1
const PERMISSION_ROWS = [
  ['recorders.read', 'recorder', null, false, false, 'See the recorder in lists, its status and overview'],
  ['live.view', 'camera', 'live.view', false, false, 'Watch live (sub stream), snapshot, live problems'],
  ['live.hd', 'camera', 'live.hd', false, false, 'Watch the main stream'],
  ['live.lowLatency', 'camera', 'live.lowLatency', false, false, 'Low-latency live video (WebRTC)'],
  ['live.audio', 'camera', 'live.audio', false, false, 'Hear sound'],
  ['ptz.control', 'camera', 'live.ptz', true, false, 'Move and zoom the camera'],
  ['talk.use', 'camera', 'live.talk', true, false, 'Two-way talk'],
  ['clips.record', 'camera', 'live.clips', true, false, 'Record a clip from live'],
  ['playback.view', 'camera', 'recordings.playback', false, false, 'Recordings, calendar, playback'],
  ['previews.view', 'camera', 'recordings.previews', false, false, 'Timeline pictures'],
  ['events.view', 'recorder', 'recordings.events', false, false, 'The recorder event log'],
  ['exports.create', 'camera', 'recordings.export', true, false, 'Save a recording as MP4'],
  ['exports.read', 'camera', 'recordings.export', false, false, 'List, see and play saved videos'],
  ['exports.download', 'camera', 'recordings.export', false, false, 'Download a saved video'],
  ['exports.manage', 'org', 'recordings.export', true, false, 'Stop or delete anyone\'s saved videos'],
  ['evidence.create', 'camera', 'recordings.evidence', true, false, 'Make an evidence pack'],
  ['evidence.read', 'camera', 'recordings.evidence', false, false, 'List and see evidence packs'],
  ['evidence.download', 'camera', 'recordings.evidence', false, false, 'Download an evidence pack'],
  ['bookmarks.read', 'camera', 'recordings.bookmarks', false, false, 'See bookmarks'],
  ['bookmarks.write', 'camera', 'recordings.bookmarks', true, false, 'Add bookmarks, and edit or delete one\'s own'],
  ['health.view', 'recorder', 'health.recorder', false, false, 'Health and disks'],
  ['settings.read', 'recorder', 'settings.read', false, false, 'Read settings, changes, backups'],
  ['settings.write', 'recorder', 'settings.write', true, false, 'Change settings, undo'],
  ['settings.backup', 'recorder', 'settings.backup', true, false, 'Take a backup'],
  ['settings.restore', 'recorder', 'settings.backup', true, true, 'Restore a backup'],
  ['alerts.view', 'recorder', 'alerts.live', false, false, 'Live alerts'],
  ['alerts.manage', 'recorder', 'alerts.live', true, false, 'Turn alerts on or off, triggers'],
  ['views.read', 'org', 'live.views', false, false, 'See shared views and tours'],
  ['views.manage', 'org', 'live.views', true, false, 'Change shared views'],
  ['tours.manage', 'org', 'live.tours', true, false, 'Change shared tours'],
  ['recorders.manage', 'site', null, true, false, 'Add, edit and remove recorders'],
  ['recorders.reconnect', 'recorder', 'tools.reconnect', true, false, 'Reconnect'],
  ['sites.manage', 'org', 'org.sites', true, false, 'Create, rename and delete sites'],
  ['members.read', 'org', null, false, false, 'See the member list'],
  ['members.manage', 'org', 'members.invite', true, false, 'Invite, remove, change roles'],
  ['groups.manage', 'org', 'members.groups', true, false, 'Groups and their members'],
  ['roles.manage', 'org', 'roles.custom', true, false, 'Custom roles'],
  ['grants.manage', 'org', 'sharing.grants', true, false, 'Share inside the organisation'],
  ['shareLinks.manage', 'org', 'sharing.guestLinks', true, false, 'Guest links'],
  ['audit.read', 'org', 'audit.log', false, false, 'The organisation\'s audit log'],
  ['apiKeys.manage', 'org', 'api.keys', true, true, 'API keys'],
  ['org.settings', 'org', null, true, true, 'The organisation\'s name and security settings'],
  ['customers.manage', 'org', 'integrator.customers', true, false, 'Create and manage customer organisations'],
  ['org.owner', 'org', null, true, true, 'Transfer ownership, delete the organisation'],
  ['grants.crossOrg', 'org', 'sharing.crossOrg', true, true, 'Share with people and organisations outside this one'],
  ['support.approve', 'org', 'support.approvalRequired', true, true, 'Approve platform support access, end support sessions'],
];

const FEATURES_OFF = new Set(['live.talk', 'api.keys', 'integrator.customers']); // the business plan's gaps here
export const PERMISSIONS = Object.freeze(PERMISSION_ROWS.map(([key, level, feature, write, sensitive, description]) => Object.freeze({
  key, level, feature, write, sensitive, description, entitled: !feature || !FEATURES_OFF.has(feature),
})));
const ALL = PERMISSIONS.filter((p) => p.entitled).map((p) => p.key);
const VIEWER = ['recorders.read', 'live.view', 'live.hd', 'live.lowLatency', 'live.audio', 'playback.view', 'previews.view',
  'events.view', 'exports.read', 'bookmarks.read', 'views.read', 'alerts.view'];

const builtin = (id, key, name, permissions) => ({ id, key, name, builtin: true, permissions, updatedAt: '2026-12-01T00:00:00.000Z' });
const ROLES = [
  builtin('r-owner', 'owner', 'Owner', ALL),
  builtin('r-admin', 'admin', 'Admin', ALL.filter((p) => p !== 'org.owner')),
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
 *   emailed?: boolean, policy?: string }} opts
 */
export function createMockOrgServer({ auth, orgPerms = ALL, platformPerms = [], support = null, features = {}, emailed = false, policy = 'p1', noOrg = false } = {}) {
  const state = {
    policy,
    noOrg, // signed in, but in no organisation (only shares): /api/me says capabilities: null
    activeOrg: noOrg ? null : 'o1',
    orgs: { o1: { id: 'o1', name: 'Acme', kind: 'business', plan: 'business', status: 'active' },
      o2: { id: 'o2', name: 'SecureCo', kind: 'integrator', plan: 'integrator', status: 'active' },
      o3: { id: 'o3', name: 'Beta Stores', kind: 'business', plan: 'pro', status: 'active' } },
    orgPerms: [...orgPerms],
    support,
    roles: ROLES.map((r) => ({ ...r })),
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
      'live.views': true, 'live.tours': true, ...features },
    featureWhyOff: { 'live.talk': 'NOT_IN_PLAN' },
    limits: { 'limit.members': { max: 25, used: state.members.length }, 'limit.guestLinks': { max: state.guestLinkMax ?? 10, used: 1 }, 'limit.guestLinkDays': { max: 30 } },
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

  const handlers = [
    ['GET', /^api\/me\/capabilities$/, () => (state.noOrg ? fail(404, 'NOT_FOUND', 'Not found.') : ok(capabilities()))],
    ['PUT', /^api\/me\/active-org$/, (m, { orgId }) => {
      if (!state.orgs[orgId]) return fail(404, 'NOT_FOUND', 'Not found.');
      state.activeOrg = orgId;
      return ok({ capabilities: capabilities() });
    }],
    ['GET', /^api\/me\/shared$/, () => ok({ items: [{ org: { id: 'o3', name: 'Beta Stores' }, recorders: [{ id: 'b1', name: 'Shop floor', cameras: [1] }] }] })],
    ['GET', /^api\/orgs\/(o\d)\/children$/, (m) => (m[1] === 'o2' ? ok({ items: [{ org: state.orgs.o1 }, { org: state.orgs.o3 }] }) : fail(403, 'PERMISSION_DENIED', 'You can\'t do that here.'))],
    ['POST', /^api\/orgs\/(o\d)\/children\/(o\d)\/enter$/, (m, body) => {
      if (m[1] !== 'o2' || m[2] !== 'o3') return fail(403, 'PERMISSION_DENIED', 'You can\'t do that here.');
      if (state.support) return fail(409, 'SUPPORT_SESSION_ACTIVE', 'Leave the current organisation first.');
      if (String(body?.reason ?? '').trim().length < 10) return fail(400, 'VALIDATION', 'Check the reason.');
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
    ['POST', /^api\/orgs\/o\d\/invitations$/, (m, { email, roleId, groupIds = [] }) => {
      if (!/^[^@\s]+@[^@\s]+$/.test(String(email ?? ''))) return fail(400, 'VALIDATION', 'Check the email address.');
      const r = findRole(roleId);
      if (!r) return fail(400, 'VALIDATION', 'Pick a role.');
      const groups = groupIds.map((id) => state.groups.find((g) => g.id === id)).filter(Boolean).map((g) => ({ id: g.id, name: g.name }));
      const inv = { id: `i${++state.nextId}`, email, role: { id: r.id, name: r.name }, groups, createdAt: '2026-12-22T10:00:00.000Z', expiresAt: '2026-12-29T10:00:00.000Z' };
      state.invitations = [...state.invitations, inv];
      return ok(invitationAnswer(inv), 201);
    }],
    ['POST', /^api\/orgs\/o\d\/invitations\/([^/]+)\/resend$/, (m) => ok(invitationAnswer(state.invitations.find((i) => i.id === m[1])))],
    ['DELETE', /^api\/orgs\/o\d\/invitations\/([^/]+)$/, (m) => { state.invitations = state.invitations.filter((i) => i.id !== m[1]); return { status: 204, body: null }; }],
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
    ['GET', /^api\/permissions$/, () => ok({ items: PERMISSIONS })],
    ['GET', /^api\/orgs\/o\d\/audit$/, (m, b, init, query) => {
      const start = Number(query.get('cursor') ?? 0);
      const action = query.get('action');
      const items = state.audit.filter((e) => !action || e.action.startsWith(action));
      const page = items.slice(start, start + 25);
      return ok({ items: page, nextCursor: start + 25 < items.length ? String(start + 25) : null });
    }],
    ['POST', /^api\/platform\/support-sessions\/([^/]+)\/elevate$/, () => { state.support = { ...state.support, writeAllowed: true }; state.policy += '+'; return ok({}); }],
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
    ...linksHandlers(state),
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
