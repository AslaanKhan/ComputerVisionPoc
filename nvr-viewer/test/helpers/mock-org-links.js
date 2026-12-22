// Guest links, saved views and the guest's own answers for the org mock (spec §9.8, §12.3; UI contract
// §12.9), shaped like src/tenancy/share-links.js answers them (toLinkView). For UI tests only.
//
// Assumed where no route is built yet (listed in the UI lane's report and in §12.9):
// - link items may carry resource.name;
// - GET /api/guest/link (a guest only) → {kind, label, expiresAt, clip?: {name, url}}.
import { fail, noContent, ok } from './mock-envelope.js';

const HOUR = 3_600_000;

/** One live link (the Gate camera, a password, 2 of 5 opens) and one withdrawn view link. */
export function linksState(now = Date.now()) {
  const at = (h) => new Date(now + h * HOUR).toISOString();
  return {
    links: [
      { id: 'l1', resource: { type: 'camera', id: 'cam-gate-1', name: 'Gate' }, permissions: ['live.view'], validFrom: null, validUntil: at(24),
        hasPassword: true, maxUses: 5, useCount: 2, ipAllow: null, playbackFrom: null, playbackTo: null, label: 'For the plumber',
        createdBy: 'u-ana@example.com', createdAt: at(-2), revokedAt: null, active: true },
      { id: 'l0', resource: { type: 'view', id: 'v-1', name: 'Entrances' }, permissions: ['live.view', 'playback.view'], validFrom: null, validUntil: at(48),
        hasPassword: false, maxUses: null, useCount: 1, ipAllow: null, playbackFrom: null, playbackTo: null, label: null,
        createdBy: 'u-ana@example.com', createdAt: at(-30), revokedAt: at(-20), active: false },
    ],
    views: [{ id: 'v-1', name: 'Entrances', tiles: [{ nvrId: 'a1b2c3d4', cameraNo: 1 }, { nvrId: 'c3d4e5f6', cameraNo: 1 }] }],
    guestLink: null,
  };
}

/** @param {object} state the org mock's state */
export function linksHandlers(state) {
  return [
    ['GET', /^api\/views$/, () => ok({ views: state.views })],
    ['GET', /^api\/guest\/link$/, () => (state.guestLink ? ok(state.guestLink) : fail(404, 'NOT_FOUND', 'Not found.'))],
    ['GET', /^api\/orgs\/o\d\/share-links$/, () => ok(state.links)],
    ['POST', /^api\/orgs\/o\d\/share-links$/, (m, body) => {
      if (!body.resource?.id || !body.permissions?.length || !body.validUntil) return fail(400, 'VALIDATION', 'Check the link.');
      if (state.refuseLinks) return fail(409, 'LIMIT_REACHED', 'You have as many guest links as your plan allows.');
      const id = `l${++state.nextId}`;
      const { password, ...rest } = body;
      state.links = [{ id, validFrom: null, maxUses: null, ipAllow: null, playbackFrom: null, playbackTo: null, label: null, ...rest,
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
