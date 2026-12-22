// Guest links, saved views and the guest's own answers for the org mock (spec §9.8, §12.3; UI contract
// §12.9), shaped like src/tenancy/share-links.js answers them (toLinkView). For UI tests only.
//
// Assumed where no route is built yet (listed in the UI lane's report and in §12.9):
// - link items may carry resource.name;
// - GET /api/guest/link (a guest only) → {kind, label, expiresAt, clip?: {name, url}}.
import { fail, noContent, ok, schemaInvalid } from './mock-envelope.js';

const HOUR = 3_600_000;
/** A saved view's row id: GET /api/views names views by slug (`id`), a link row by this uuid. */
const VIEW_UUIDS = Object.freeze({ entrances: '0193f3a0-7777-7000-8000-00000000e001' });

/**
 * The resource as share-links.js stores it: a view sent by its slug (or uuid) becomes its uuid, named by
 * the view; a view not in the org is null (the server's VALIDATION).
 */
function storedResource(state, resource) {
  if (resource.type !== 'view') return resource;
  const view = state.views.find((v) => v.id === resource.id || VIEW_UUIDS[v.id] === resource.id);
  return view ? { type: 'view', id: VIEW_UUIDS[view.id] ?? `uuid-${view.id}`, name: view.name } : null;
}

/** One live link (the Gate camera, a password, 2 of 5 opens) and one withdrawn view link. */
export function linksState(now = Date.now()) {
  const at = (h) => new Date(now + h * HOUR).toISOString();
  return {
    links: [
      { id: 'l1', resource: { type: 'camera', id: 'cam-gate-1', name: 'Gate' }, permissions: ['live.view'], validFrom: null, validUntil: at(24),
        hasPassword: true, maxUses: 5, useCount: 2, ipAllow: null, playbackFrom: null, playbackTo: null, label: 'For the plumber',
        createdBy: 'u-ana@example.com', createdAt: at(-2), revokedAt: null, active: true },
      { id: 'l0', resource: { type: 'view', id: VIEW_UUIDS.entrances, name: 'Entrances' }, permissions: ['live.view', 'playback.view'], validFrom: null, validUntil: at(48),
        hasPassword: false, maxUses: null, useCount: 1, ipAllow: null, playbackFrom: null, playbackTo: null, label: null,
        createdBy: 'u-ana@example.com', createdAt: at(-30), revokedAt: at(-20), active: false },
    ],
    views: [{ id: 'entrances', name: 'Entrances', tiles: [{ nvrId: 'a1b2c3d4', cameraNo: 1 }, { nvrId: 'c3d4e5f6', cameraNo: 1 }] }],
    guestLink: null,
  };
}

/** share-link-rows.js createLinkSchema's issues, as plainIssues words them. */
function linkIssues(body) {
  const issues = [];
  if (!body.resource?.id) issues.push({ path: 'resource.id', message: 'This is required.' });
  if (!body.permissions?.length) issues.push({ path: 'permissions', message: 'Choose at least 1.' });
  if (!body.validUntil) issues.push({ path: 'validUntil', message: 'This is required.' });
  if (body.password !== undefined && String(body.password).length < 8) issues.push({ path: 'password', message: 'Use at least 8 characters.' });
  if (!issues.length && body.validFrom && Date.parse(body.validUntil) <= Date.parse(body.validFrom)) {
    issues.push({ path: 'validUntil', message: 'The link must end after it starts.' });
  }
  return issues;
}

/** @param {object} state the org mock's state */
export function linksHandlers(state) {
  return [
    ['GET', /^api\/views$/, () => ok({ views: state.views })],
    ['GET', /^api\/guest\/link$/, () => (state.guestLink ? ok(state.guestLink) : fail(404, 'NOT_FOUND', 'Not found.'))],
    ['GET', /^api\/orgs\/o\d\/share-links$/, () => ok(state.links)],
    ['POST', /^api\/orgs\/o\d\/share-links$/, (m, body) => {
      const issues = linkIssues(body);
      if (issues.length) return schemaInvalid(issues);
      if (state.refuseLinks) return fail(409, 'LIMIT_REACHED', 'You have as many guest links as your plan allows.');
      const resource = storedResource(state, body.resource);
      if (!resource) return fail(400, 'VALIDATION', 'That camera, view, clip or evidence pack does not exist here.');
      const id = `l${++state.nextId}`;
      const { password, ...rest } = body;
      state.links = [{ id, validFrom: null, maxUses: null, ipAllow: null, playbackFrom: null, playbackTo: null, label: null, ...rest, resource,
        hasPassword: Boolean(password), useCount: 0, createdBy: 'u-ana@example.com', createdAt: new Date().toISOString(), revokedAt: null, active: true }, ...state.links];
      return ok({ id, url: `http://nvr.test/s/guest_token_${id}_0123456789abcdefghijklmnopqrstu` }, 201);
    }],
    ['DELETE', /^api\/orgs\/o\d\/share-links\/([^/]+)$/, (m) => {
      const link = state.links.find((l) => l.id === m[1]);
      if (!link) return fail(404, 'NOT_FOUND', 'Not found.');
      state.links = state.links.map((l) => (l.id === link.id ? { ...l, revokedAt: new Date().toISOString(), active: false } : l));
      return noContent();
    }],
  ];
}
