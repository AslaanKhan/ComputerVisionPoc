// The org's side of support for the org mock (spec §11.2, §11.4, §12.3; UI contract §12.9), shaped like
// src/tenancy/orgs.js, src/platform/org-support.js and src/platform/approvals.js answer them. For UI
// tests only; nothing under public/ imports it.
import { fail, notInPlan, ok, schemaInvalid } from './mock-envelope.js';

const MINUTE = 60_000;
const SECURITY_KEYS = new Set(['require2fa', 'sessionIdleHours', 'ipAllowlist', 'supportApprovalRequired', 'supportEmails']);

/** One pending request (View as Ravi), one denied; one live platform session, one ended integrator one. */
export function orgSupportState(now = Date.now()) {
  const at = (minutes) => new Date(now + minutes * MINUTE).toISOString();
  return {
    orgSecurity: { supportApprovalRequired: true },
    approvalRequests: [
      { id: 'ar1', orgId: 'o1', kind: 'support_access', requestedBy: 'u-sam', requesterName: 'Sam Support', status: 'pending',
        payload: { mode: 'impersonate', targetUserId: 'u2', reason: 'Ravi cannot see the lobby camera since Monday', minutes: 30, write: false },
        decidedBy: null, decidedAt: null, decisionNote: null, expiresAt: at(50), createdAt: at(-10) },
      { id: 'ar0', orgId: 'o1', kind: 'support_access', requestedBy: 'u-sam', requesterName: 'Sam Support', status: 'denied',
        payload: { mode: 'enter', reason: 'Checking the recorder clock', minutes: 60, write: false },
        decidedBy: 'u-ana@example.com', decidedAt: at(-3000), decisionNote: 'Not this week', expiresAt: at(-2950), createdAt: at(-3010) },
    ],
    orgSupportSessions: [
      { id: 'os-live', staffUserId: 'u-sam', orgId: 'o1', mode: 'enter', targetUserId: null, reason: 'Recorder offline since this morning',
        ticketRef: 'T-881', writeAllowed: false, writeElevatedAt: null, approvalRequestId: null, breakGlass: false,
        startedAt: at(-5), expiresAt: at(55), endedAt: null, endedReason: null, via: 'platform', staffName: 'Sam Support', targetName: null },
      { id: 'os-old', staffUserId: 'u-int', orgId: 'o1', mode: 'impersonate', targetUserId: 'u3', reason: 'Set up the new camera for Priya',
        ticketRef: null, writeAllowed: true, writeElevatedAt: at(-2870), approvalRequestId: null, breakGlass: false,
        startedAt: at(-2880), expiresAt: at(-2760), endedAt: at(-2760), endedReason: 'expired', via: 'integrator',
        staffName: 'Ines Okafor', targetName: 'Priya Shah' },
    ],
  };
}

const holds = (state, perms) => perms.some((p) => state.orgPerms.includes(p));

function orgHandlers(state) {
  const view = (id) => ({ ...state.orgs[id], slug: id, parent: null, security: state.orgSecurity });
  return [
    ['GET', /^api\/orgs\/(o\d)$/, (m) => (state.orgs[m[1]] ? ok(view(m[1])) : fail(404, 'NOT_FOUND', 'Not found.'))],
    ['PATCH', /^api\/orgs\/(o\d)$/, (m, body) => {
      if (!holds(state, ['org.settings'])) return fail(403, 'PERMISSION_DENIED', 'You can\'t do that here.');
      const security = body.security ?? {};
      // orgs.js securitySchema is strict; a setting the plan leaves out is fromDeny's NOT_IN_PLAN.
      const extra = Object.keys(security).filter((k) => !SECURITY_KEYS.has(k));
      if (extra.length) return schemaInvalid(extra.map((k) => ({ path: `security.${k}`, message: 'This field is not accepted.' })));
      if (state.refuseOrgPatch) return notInPlan('support.approvalRequired');
      state.orgSecurity = { ...state.orgSecurity, ...security };
      return ok(view(m[1]));
    }],
  ];
}

function supportHandlers(state) {
  const decide = (status) => (m, body) => {
    if (!holds(state, ['support.approve'])) return fail(403, 'PERMISSION_DENIED', 'You can\'t do that here.');
    const r = state.approvalRequests.find((x) => x.id === m[1] && x.status === 'pending');
    if (!r) return fail(404, 'NOT_FOUND', 'This request has already been answered or has run out of time.');
    const decided = { ...r, status, decidedBy: 'u-ana@example.com', decidedAt: new Date().toISOString(), decisionNote: body.note ?? null };
    state.approvalRequests = state.approvalRequests.map((x) => (x.id === r.id ? decided : x));
    return ok(decided);
  };
  return [
    ['GET', /^api\/orgs\/o\d\/support-sessions$/, () => (holds(state, ['support.approve', 'org.owner', 'audit.read'])
      ? ok({ items: state.orgSupportSessions }) : fail(403, 'PERMISSION_DENIED', 'You can\'t do that here.'))],
    ['POST', /^api\/orgs\/o\d\/support-sessions\/([^/]+)\/end$/, (m) => {
      if (!holds(state, ['support.approve', 'org.owner'])) return fail(403, 'PERMISSION_DENIED', 'You can\'t do that here.');
      const s = state.orgSupportSessions.find((x) => x.id === m[1] && !x.endedAt);
      if (!s) return fail(404, 'NOT_FOUND', 'Not found.');
      const ended = { ...s, endedAt: new Date().toISOString(), endedReason: 'revoked_by_org' };
      state.orgSupportSessions = state.orgSupportSessions.map((x) => (x.id === s.id ? ended : x));
      // org-support.js end answers the row's view, without the names the list adds.
      const { staffName, targetName, ...view } = ended;
      return ok(view);
    }],
    ['GET', /^api\/orgs\/o\d\/approval-requests$/, () => (holds(state, ['support.approve'])
      ? ok(state.approvalRequests) : fail(403, 'PERMISSION_DENIED', 'You can\'t do that here.'))],
    ['POST', /^api\/orgs\/o\d\/approval-requests\/([^/]+)\/approve$/, decide('approved')],
    ['POST', /^api\/orgs\/o\d\/approval-requests\/([^/]+)\/deny$/, decide('denied')],
  ];
}

/** @param {object} state the org mock's state (orgs, orgPerms and the fields above) */
export const orgSupportHandlers = (state) => [...orgHandlers(state), ...supportHandlers(state)];
