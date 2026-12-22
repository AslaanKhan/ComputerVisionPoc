// Grants and sharing for the org mock (spec §3.8, §12.3; UI contract §12.9), shaped like
// src/tenancy/grants.js answers them (GrantView). For UI tests only; nothing under public/ imports it.
//
// Assumed where no route is built yet (listed in the UI lane's report and in §12.9):
// - GET /api/nvrs items carry `uuid` (the recorder's id for grants) when sign-in is on (mock-org-tenancy.js);
// - GET /api/nvrs/:id/cameras items carry `uuid` (the camera's id for grants);
// - POST /api/orgs/:org/share-email {email, resource, roleId, …} → 201 {grant} for an existing account,
//   or 201 {invitation: {id, email, link, expiresAt}} when the address has no account yet.
import { fail, invalid, noContent, notInPlan, ok, schemaInvalid } from './mock-envelope.js';

const cam = (nvrId, cameraNo, name, uuid) => ({ cameraNo, name, uuid, online: true, sub: { stream: `nvr_${nvrId}_${cameraNo}02`, codec: 'H264' } });
export const CAMERAS = Object.freeze({
  a1b2c3d4: [cam('a1b2c3d4', 1, 'Gate', 'cam-gate-1'), cam('a1b2c3d4', 2, 'Parking', 'cam-gate-2')],
  c3d4e5f6: [cam('c3d4e5f6', 1, 'Lobby', 'cam-lobby-1')],
});

/** Three shares: Priya on site Main (weekdays, until a date), Managers on the whole org, Ravi on the Lobby NVR. */
export function sharingState() {
  return {
    grants: [
      { id: 'gr1', subject: { type: 'user', id: 'u3' }, resource: { type: 'site', id: 's-main' }, roleId: 'r-viewer',
        validFrom: null, validUntil: '2027-06-30T18:30:00.000Z', schedule: { tz: 'Asia/Kolkata', windows: [{ days: [1, 2, 3, 4, 5], from: '09:00', to: '18:00' }] },
        ipAllow: null, playbackMaxDays: null, note: null, crossOrg: false, createdAt: '2026-12-01T00:00:00.000Z', revokedAt: null },
      { id: 'gr2', subject: { type: 'group', id: 'g1' }, resource: { type: 'org', id: 'o1' }, roleId: 'r-viewer',
        validFrom: null, validUntil: null, schedule: null, ipAllow: null, playbackMaxDays: 30, note: 'Shop managers', crossOrg: false,
        createdAt: '2026-12-02T00:00:00.000Z', revokedAt: null },
      { id: 'gr3', subject: { type: 'user', id: 'u2' }, resource: { type: 'recorder', id: 'rec-lobby' }, roleId: 'r-viewer',
        validFrom: null, validUntil: null, schedule: null, ipAllow: ['203.0.113.0/24'], playbackMaxDays: null, note: null, crossOrg: false,
        createdAt: '2026-12-03T00:00:00.000Z', revokedAt: null },
    ],
  };
}

function names(state) {
  const subject = ({ type, id }) => {
    if (type === 'user') {
      const m = state.members.find((x) => x.user.id === id);
      return m ? { type, id, name: m.user.name, email: m.user.email } : { type, id, name: null, email: null };
    }
    if (type === 'org') return { type, id, name: state.orgs[id]?.name ?? null };
    return { type, id, name: type === 'group' ? state.groups.find((g) => g.id === id)?.name ?? null : null };
  };
  const resource = ({ type, id }) => {
    const recorder = state.recorders.find((r) => r.uuid === id);
    const camera = Object.values(CAMERAS).flat().find((c) => c.uuid === id);
    const name = { org: state.orgs[id]?.name, site: state.sites.find((s) => s.id === id)?.name, recorder: recorder?.name, camera: camera?.name }[type];
    return { type, id, name: name ?? null };
  };
  return { subject, resource };
}

function view(state, g) {
  const n = names(state);
  const role = state.roles.find((r) => r.id === g.roleId);
  const { roleId, ...rest } = g;
  return { ...rest, subject: n.subject(g.subject), resource: n.resource(g.resource), role: { id: roleId, name: role?.name ?? '' } };
}

const FIELDS = ['roleId', 'validFrom', 'validUntil', 'schedule', 'ipAllow', 'playbackMaxDays', 'note'];

/** grants.js: its own refusals name their field (invalid(path, message)); a schedule off the plan is NOT_IN_PLAN. */
function checkBody(state, body) {
  if (!state.roles.some((r) => r.id === body.roleId)) return invalid([{ path: 'roleId', message: 'That role does not exist here.' }]);
  if (body.validFrom && body.validUntil && Date.parse(body.validUntil) <= Date.parse(body.validFrom)) {
    return invalid([{ path: 'validUntil', message: 'The grant must end after it starts.' }]);
  }
  if (state.refuseSchedules && body.schedule) return notInPlan('sharing.schedules');
  return null;
}

/** @param {object} state the org mock's state (members, groups, sites, recorders, roles, orgs and the grants above) */
export function sharingHandlers(state) {
  const add = (subject, resource, body, extra = {}) => {
    const grant = { id: `gr${++state.nextId}`, subject, resource, validFrom: null, validUntil: null, schedule: null, ipAllow: null,
      playbackMaxDays: null, note: null, crossOrg: false, createdAt: '2026-12-22T10:00:00.000Z', revokedAt: null, ...body, ...extra };
    state.grants = [...state.grants, grant];
    return grant;
  };
  return [
    ['GET', /^api\/nvrs\/([^/]+)\/cameras$/, (m) => ok({ cameras: CAMERAS[m[1]] ?? [], media: { running: true, url: '/media' } })],
    ['GET', /^api\/orgs\/o\d\/grants$/, () => ok({ items: state.grants.map((g) => view(state, g)) })],
    ['POST', /^api\/orgs\/o\d\/grants$/, (m, body) => {
      // createGrantSchema: subject and resource are required, each its own issue.
      const missing = ['subject', 'resource'].filter((k) => !body[k]?.id || !body[k]?.type);
      if (missing.length) return schemaInvalid(missing.map((path) => ({ path, message: 'This is required.' })));
      if (body.subject.type === 'org' && body.subject.id === state.activeOrg) return invalid([{ path: 'subject', message: 'Give your own org a role, not a grant.' }]);
      const refused = checkBody(state, body);
      if (refused) return refused;
      const { subject, resource, ...fields } = body;
      return ok(view(state, add(subject, resource, fields, { crossOrg: subject.type === 'org' })), 201);
    }],
    ['PATCH', /^api\/orgs\/o\d\/grants\/([^/]+)$/, (m, body) => {
      const grant = state.grants.find((g) => g.id === m[1]);
      if (!grant) return fail(404, 'NOT_FOUND', 'Not found.');
      // patchGrantSchema is strict: each other key is its own issue.
      const extra = Object.keys(body).filter((k) => !FIELDS.includes(k));
      if (extra.length) return schemaInvalid(extra.map((path) => ({ path, message: 'This field is not accepted.' })));
      const refused = checkBody(state, { ...grant, ...body });
      if (refused) return refused;
      const changed = { ...grant, ...body };
      state.grants = state.grants.map((g) => (g.id === grant.id ? changed : g));
      return ok(view(state, changed));
    }],
    ['DELETE', /^api\/orgs\/o\d\/grants\/([^/]+)$/, (m) => {
      if (!state.grants.some((g) => g.id === m[1])) return fail(404, 'NOT_FOUND', 'Not found.');
      state.grants = state.grants.filter((g) => g.id !== m[1]);
      return noContent();
    }],
    ['POST', /^api\/orgs\/o\d\/share-email$/, (m, { email, resource, ...fields }) => {
      const refused = checkBody(state, fields);
      if (refused) return refused;
      if (email === 'known@other.test') return ok({ grant: view(state, add({ type: 'user', id: 'u-other' }, resource, fields, { crossOrg: true })) }, 201);
      return ok({ invitation: { id: `i${++state.nextId}`, email, link: 'http://nvr.test/#/invite?token=share_invite_token_0123456789', expiresAt: '2026-12-29T10:00:00.000Z' } }, 201);
    }],
  ];
}
