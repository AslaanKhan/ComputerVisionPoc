// "Give access" for the org mock, shaped like src/tenancy/access.js, effective-access.js and the access part
// of src/identity/invitations.js answer. For UI tests only; nothing under public/ imports it.
import { fail, invalid, ok } from './mock-envelope.js';
import { CAMERAS } from './mock-org-sharing.js';

const cameras = (state) => state.recorders.flatMap((r) => (CAMERAS[r.id] ?? []).map((c) => ({ id: c.uuid, name: c.name, cameraNo: c.cameraNo, recorderId: r.uuid })));
export const placesOf = (state) => ({ sites: state.sites.map(({ id, name }) => ({ id, name })),
  recorders: state.recorders.map((r) => ({ id: r.uuid, name: r.name, siteId: r.siteId })), cameras: cameras(state) });

/** The role of a place: its roleId, the one with exactly its permissions, or a new one. */
function roleOf(state, { roleId, permissions }) {
  if (roleId) return state.roles.find((r) => r.id === roleId);
  const wanted = [...permissions].sort().join();
  const found = state.roles.find((r) => [...r.permissions].sort().join() === wanted);
  if (found) return found;
  const made = { id: `r${++state.nextId}`, name: 'Custom access', builtin: false, permissions, updatedAt: '2026-12-22T10:00:00.000Z' };
  state.roles = [...state.roles, made];
  return made;
}

/** An invitation's places as InvitationView gives them. */
export function invitationAccess(state, access) {
  const all = placesOf(state);
  const names = new Map([...all.sites, ...all.recorders, ...all.cameras].map((p) => [p.id, p.name]));
  return access.map(({ permissions, roleId, resource, ...limits }) => {
    const role = roleOf(state, { roleId, permissions });
    return { resource: { ...resource, name: names.get(resource.id) ?? null }, here: true, role: { id: role.id, name: role.name }, ...limits };
  });
}

const EMPTY = { validFrom: null, validUntil: null, schedule: null, ipAllow: null, playbackMaxDays: null, note: null, crossOrg: false, createdAt: '2026-12-22T10:00:00.000Z', revokedAt: null };

export function accessHandlers(state) {
  return [
    ['GET', /^api\/orgs\/o\d\/places$/, () => ok(placesOf(state))],
    ['POST', /^api\/orgs\/o\d\/access$/, (m, { subject, roleId, access = [], revoke = [], seen }) => {
      if (state.refuseAccess) return fail(403, 'ESCALATION', 'You cannot give access you do not have yourself.');
      if (!subject?.id) return invalid([{ path: 'subject', message: 'This is required.' }]);
      if (revoke.some((id) => !state.grants.some((g) => g.id === id))) return fail(409, 'STALE', 'This changed since you opened it.');
      if (seen) {
        const role = state.members.find((x) => x.user.id === subject.id)?.role.id;
        const ids = state.grants.filter((g) => g.subject.type === subject.type && g.subject.id === subject.id).map((g) => g.id);
        if ((seen.roleId && seen.roleId !== role) || [...ids].sort().join() !== [...seen.grantIds].sort().join()) return fail(409, 'STALE', 'Someone else changed this. Reload and try again.');
      }
      if (roleId) {
        const role = state.roles.find((r) => r.id === roleId);
        state.members = state.members.map((x) => (x.user.id === subject.id ? { ...x, role: { id: role.id, name: role.name } } : x));
      }
      const made = access.map(({ permissions, roleId: placeRole, ...place }) => ({ ...EMPTY, ...place, id: `gr${++state.nextId}`, subject, roleId: roleOf(state, { roleId: placeRole, permissions }).id }));
      state.grants = [...state.grants.filter((g) => !revoke.includes(g.id)), ...made];
      return ok({ subject, grants: state.grants.filter((g) => g.subject.id === subject.id), added: made.length, revoked: revoke.length });
    }],
    ['GET', /^api\/orgs\/o\d\/members\/([^/]+)\/access$/, (m) => {
      const member = state.members.find((x) => x.user.id === decodeURIComponent(m[1]));
      return member ? ok(state.memberAccess ?? { member: { ...member.user, status: member.status }, role: member.role, groups: member.groups, places: [], orgNetworks: false, otherOrgShares: false }) : fail(404, 'NOT_FOUND', 'Not found.');
    }],
  ];
}
