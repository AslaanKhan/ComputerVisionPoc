// Sites, recorders' sites and groups for the org mock (spec §12.2, §12.3; UI contract §12.9), shaped
// like src/tenancy/sites.js and groups.js answer them. For UI tests only.
//
// Assumed where no route is built yet (listed in the UI lane's report and in §12.9):
// - GET /api/nvrs items carry siteId and uuid (the recorder's id for grants) when sign-in is on;
// - PUT /api/nvrs/:id/site { siteId } moves a recorder (:id is the public id) → { id, siteId }.
import { fail, noContent, ok, schemaInvalid } from './mock-envelope.js';

const MAX_SITE_NAME = 80;
const MAX_GROUP_NAME = 60;

/** The starting sites, recorders and groups (Ravi is in Managers). */
export function tenancyState() {
  return {
    sites: [
      { id: 's-main', name: 'Main', timezone: 'Asia/Kolkata', address: '12 MG Road, Pune', createdAt: '2026-11-01T00:00:00.000Z' },
      { id: 's-gate', name: 'Gate', timezone: 'Asia/Kolkata', address: null, createdAt: '2026-11-02T00:00:00.000Z' },
    ],
    recorders: [
      { id: 'a1b2c3d4', uuid: 'rec-gate', name: 'Front gate NVR', vendor: 'hikvision', siteId: 's-gate' },
      { id: 'c3d4e5f6', uuid: 'rec-lobby', name: 'Lobby NVR', vendor: 'cpplus', siteId: 's-main' },
    ],
    groups: [{ id: 'g1', name: 'Managers', description: 'Shop managers' }],
  };
}

const siteView = (state, s) => ({ ...s, recorderCount: state.recorders.filter((r) => r.siteId === s.id).length });
const groupView = (state, g) => ({ ...g, memberCount: state.members.filter((m) => m.groups.some((x) => x.id === g.id)).length });
const nameTaken = (list, name, id) => list.some((x) => x.id !== id && x.name.toLowerCase() === name.toLowerCase());
/** A name's issue as plainIssues words it (plainName: trimmed, 1..max), or null. */
const nameIssue = (name, max) => {
  if (typeof name !== 'string' || !name.trim()) return { path: 'name', message: 'This is required.' };
  return name.trim().length > max ? { path: 'name', message: `Use at most ${max} characters.` } : null;
};
/** sites.js createSchema: the name and a known time zone, each its own issue. */
const siteIssues = (body) => [nameIssue(body.name, MAX_SITE_NAME),
  body.timezone ? null : { path: 'timezone', message: 'This is required.' }].filter(Boolean);

function siteHandlers(state) {
  const findSite = (id) => state.sites.find((s) => s.id === id);
  return [
    ['GET', /^api\/orgs\/o\d\/sites$/, () => ok({ items: state.sites.map((s) => siteView(state, s)) })],
    ['POST', /^api\/orgs\/o\d\/sites$/, (m, body) => {
      const issues = siteIssues(body);
      if (issues.length) return schemaInvalid(issues);
      if (nameTaken(state.sites, body.name)) return fail(409, 'NAME_TAKEN', 'That name is already taken.');
      const site = { id: `s${++state.nextId}`, name: body.name.trim(), timezone: body.timezone, address: body.address ?? null, createdAt: '2026-12-22T10:00:00.000Z' };
      state.sites = [...state.sites, site];
      return ok(siteView(state, site), 201);
    }],
    ['PATCH', /^api\/orgs\/o\d\/sites\/([^/]+)$/, (m, body) => {
      const site = findSite(m[1]);
      if (!site) return fail(404, 'NOT_FOUND', 'Not found.');
      if (!Object.keys(body).length) return schemaInvalid([{ path: '', message: 'Nothing to change.' }]);
      const issue = body.name === undefined ? null : nameIssue(body.name, MAX_SITE_NAME);
      if (issue) return schemaInvalid([issue]);
      if (body.name !== undefined && nameTaken(state.sites, body.name, site.id)) return fail(409, 'NAME_TAKEN', 'That name is already taken.');
      const next = { ...site, ...body };
      state.sites = state.sites.map((s) => (s.id === site.id ? next : s));
      return ok(siteView(state, next));
    }],
    ['DELETE', /^api\/orgs\/o\d\/sites\/([^/]+)$/, (m) => {
      const site = findSite(m[1]);
      if (!site) return fail(404, 'NOT_FOUND', 'Not found.');
      const count = siteView(state, site).recorderCount;
      if (count) return fail(409, 'SITE_NOT_EMPTY', 'Move or remove the recorders in this site first.', { recorders: count });
      state.sites = state.sites.filter((s) => s.id !== site.id);
      return noContent();
    }],
    ['GET', /^api\/nvrs$/, () => ok(state.recorders)],
    ['PUT', /^api\/nvrs\/([^/]+)\/site$/, (m, body) => {
      const recorder = state.recorders.find((r) => r.id === m[1]);
      if (!recorder || !findSite(body.siteId)) return fail(404, 'NOT_FOUND', 'Not found.');
      state.recorders = state.recorders.map((r) => (r.id === recorder.id ? { ...r, siteId: body.siteId } : r));
      return ok({ id: recorder.id, siteId: body.siteId });
    }],
  ];
}

function groupHandlers(state) {
  const findGroup = (id) => state.groups.find((g) => g.id === id);
  const setMembers = (groupId, userIds) => {
    const group = findGroup(groupId);
    state.members = state.members.map((mem) => {
      const others = mem.groups.filter((x) => x.id !== groupId);
      return { ...mem, groups: userIds.includes(mem.user.id) ? [...others, { id: group.id, name: group.name }] : others };
    });
  };
  return [
    ['GET', /^api\/orgs\/o\d\/groups$/, () => ok({ items: state.groups.map((g) => groupView(state, g)) })],
    ['POST', /^api\/orgs\/o\d\/groups$/, (m, body) => {
      const issue = nameIssue(body.name, MAX_GROUP_NAME);
      if (issue) return schemaInvalid([issue]);
      if (nameTaken(state.groups, body.name)) return fail(409, 'NAME_TAKEN', 'That name is already taken.');
      const group = { id: `g${++state.nextId}`, name: body.name.trim(), description: body.description ?? '' };
      state.groups = [...state.groups, group];
      return ok(groupView(state, group), 201);
    }],
    ['PATCH', /^api\/orgs\/o\d\/groups\/([^/]+)$/, (m, body) => {
      const group = findGroup(m[1]);
      if (!group) return fail(404, 'NOT_FOUND', 'Not found.');
      const issue = body.name === undefined ? null : nameIssue(body.name, MAX_GROUP_NAME);
      if (issue) return schemaInvalid([issue]);
      if (body.name !== undefined && nameTaken(state.groups, body.name, group.id)) return fail(409, 'NAME_TAKEN', 'That name is already taken.');
      const next = { ...group, ...body };
      state.groups = state.groups.map((g) => (g.id === group.id ? next : g));
      return ok(groupView(state, next));
    }],
    ['DELETE', /^api\/orgs\/o\d\/groups\/([^/]+)$/, (m) => {
      if (!findGroup(m[1])) return fail(404, 'NOT_FOUND', 'Not found.');
      setMembers(m[1], []);
      state.groups = state.groups.filter((g) => g.id !== m[1]);
      return noContent();
    }],
    ['PUT', /^api\/orgs\/o\d\/groups\/([^/]+)\/members$/, (m, body) => {
      if (!findGroup(m[1])) return fail(404, 'NOT_FOUND', 'Not found.');
      if (!Array.isArray(body.userIds)) return schemaInvalid([{ path: 'userIds', message: body.userIds === undefined ? 'This is required.' : 'This is not the right kind of value.' }]);
      // groups.js: a grant to the group above the caller's own rights is assertCanGive's ESCALATION.
      if (state.refuseGroupMembers) return fail(403, 'ESCALATION', 'You can only give permissions you have yourself.', { missing: ['ptz.control'] });
      setMembers(m[1], body.userIds);
      return ok({ id: m[1], userIds: body.userIds });
    }],
  ];
}

/** The handlers, as [method, pattern, (match, body, init, query) => answer]. */
export const tenancyHandlers = (state) => [...siteHandlers(state), ...groupHandlers(state)];
