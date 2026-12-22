// Every route that judges access on a camera named in its body is paired with its own handler
// here: the camera the access layer judges must be the camera the handler acts on, and a body
// that names a camera twice, or another recorder, is refused by both.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { withAccess } from '../src/web/access.js';
import { createRequestContexts } from '../src/web/context.js';
import { appRoutes } from '../src/web/app-routes.js';
import { recordingRoutes } from '../src/web/recording-routes.js';
import { clipRoutes } from '../src/web/clip-routes.js';
import { liveRoutes } from '../src/web/live-routes.js';
import { bookmarkRoutes } from '../src/web/bookmark-routes.js';

const REC_A = 'aaaaaaaa';
const REC_B = 'bbbbbbbb';
const STREAM_RE = /^nvr_(?<id>[a-f0-9]{8})_(?<sid>\d{3,5})$/;
const placeOfStream = (stream) => {
  const m = STREAM_RE.exec(stream)?.groups;
  return m ? { recorderId: m.id, cameraNo: Math.floor(Number(m.sid) / 100) } : null;
};

/** Builds one route module with fakes that note the camera each handler acts on. */
function harness() {
  const acted = [];
  const note = (recorderId, cameraNo) => acted.push({ recorderId, cameraNo: Number(cameraNo) });
  const store = { get: (id) => ({ id, name: 'r' }), list: () => [] };
  const service = {
    playbackSource: async (nvr, { cameraNo }) => { note(nvr.id, cameraNo); return null; },
    recordingSupport: async () => ({}),
    endPlayback: () => {},
  };
  const clips = {
    available: async () => ({ available: true }),
    running: () => [],
    start: async ({ nvrId, source }) => { note(nvrId, Math.floor(Number(source) / 100)); return { id: 'x' }; },
  };
  const routes = [
    ...recordingRoutes({ findNvr: (res, id) => ({ id }), service, media: { status: () => ({ running: true }) }, playback: {}, sendIsapiError: () => {} }),
    ...clipRoutes({ store, service, clips, ensureStream: async () => true, playback: {} }),
    ...liveRoutes({
      store,
      stats: { report: (stream) => { const p = placeOfStream(stream); note(p.recorderId, p.cameraNo); }, summary: () => [] },
      presence: { beat: (stream) => { const p = placeOfStream(stream); note(p.recorderId, p.cameraNo); return true; } },
    }),
    ...bookmarkRoutes({ store, bookmarks: { add: async (v) => { note(v.nvrId, v.cameraNo); return v; } } }),
  ];
  return { routes, acted };
}

/** A signed-in user allowed everything, noting each resource judged. */
function userContexts() {
  const judged = [];
  const contexts = {
    forRequest: () => Object.freeze({
      principal: { kind: 'user', userId: 'u1' }, snap: { org: { id: 'o1' } },
      can: (perm, ref) => { judged.push(ref); return ref ? { allow: true } : { allow: false, code: 'NOT_FOUND', status: 404 }; },
    }),
  };
  return { contexts, judged };
}

/** The whole route table, with fakes for every part. */
function allAppRoutes() {
  const store = { get: () => null, list: () => [] };
  return appRoutes({
    store, service: {}, media: { status: () => ({ running: false }), target: () => null }, views: { list: () => [] },
    playback: { closeRecorder: async () => {} }, ensureStream: async () => null, live: { stats: { summary: () => [] }, keeper: null },
  });
}

const legacyContexts = () => createRequestContexts({ now: () => Date.parse('2026-12-22T10:00:00Z') });

function fakeRes() {
  return {
    statusCode: 0, body: null, headersSent: false,
    writeHead(status) { this.statusCode = status; this.headersSent = true; },
    end(text) { this.body = text ? JSON.parse(text) : null; },
    on() {},
  };
}

const bodyReq = (body) => Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), { headers: {}, socket: { remoteAddress: '127.0.0.1' } });

async function send(routes, contexts, method, path, body) {
  const route = routes.find((r) => r.method === method && r.pattern.test(path));
  assert.ok(route, `${method} ${path} exists`);
  const guarded = withAccess(route, { contexts });
  const res = fakeRes();
  await guarded.handler({ req: bodyReq(body), res, params: route.pattern.exec(path).groups ?? {}, url: new URL(`http://localhost${path}`) });
  return res;
}

const START = '2026-12-21T10:00:00';
const END = '2026-12-21T10:05:00';
/** The real client body of each route, and the camera it names. */
const CASES = [
  ['POST', `/api/nvrs/${REC_A}/playback`, { camera: 16, start: START }, { recorderId: REC_A, cameraNo: 16 }],
  ['POST', `/api/nvrs/${REC_A}/exports`, { camera: 16, start: START, end: END }, { recorderId: REC_A, cameraNo: 16 }],
  ['POST', `/api/nvrs/${REC_A}/clips`, { streamId: '1601' }, { recorderId: REC_A, cameraNo: 16 }],
  ['POST', '/api/live-stats', { stream: `nvr_${REC_A}_1601`, firstFrameMs: 800 }, { recorderId: REC_A, cameraNo: 16 }],
  ['POST', '/api/live-presence', { stream: `nvr_${REC_A}_1601`, viewer: '0123456789abcdef', watching: true }, { recorderId: REC_A, cameraNo: 16 }],
  ['POST', '/api/bookmarks', { nvrId: REC_A, cameraNo: 16, start: START }, { recorderId: REC_A, cameraNo: 16 }],
];

for (const [method, path, body, place] of CASES) {
  test(`${method} ${path}: the camera judged is the camera the handler acts on`, async () => {
    // Arrange
    const { routes, acted } = harness();
    const { contexts, judged } = userContexts();

    // Act
    await send(routes, contexts, method, path, body);

    // Assert
    assert.ok(judged.length >= 1, 'the access layer judged a resource');
    for (const ref of judged) assert.deepEqual({ recorderId: ref?.recorderId, cameraNo: ref?.cameraNo }, place);
    assert.deepEqual(acted, [place]);
  });
}

/** Bodies that name a camera twice, or another recorder than the path's. */
const CONFLICTS = [
  ['POST', `/api/nvrs/${REC_A}/playback`, { camera: 16, cameraNo: 1, start: START }],
  ['POST', `/api/nvrs/${REC_A}/playback`, { camera: 16, nvrId: REC_B, start: START }],
  ['POST', `/api/nvrs/${REC_A}/exports`, { camera: 16, cameraNo: 1, start: START, end: END }],
  ['POST', `/api/nvrs/${REC_A}/exports`, { camera: 16, stream: `nvr_${REC_B}_101`, start: START, end: END }],
  ['POST', `/api/nvrs/${REC_A}/clips`, { stream: `nvr_${REC_B}_101`, streamId: '1601' }],
  ['POST', `/api/nvrs/${REC_A}/clips`, { streamId: '1601', cameraNo: 1 }],
  ['POST', '/api/live-stats', { stream: `nvr_${REC_A}_1601`, nvrId: REC_B, cameraNo: 1, firstFrameMs: 800 }],
  ['POST', '/api/live-presence', { stream: `nvr_${REC_A}_1601`, cameraNo: 1, viewer: '0123456789abcdef', watching: true }],
  ['POST', '/api/bookmarks', { nvrId: REC_A, cameraNo: 16, stream: `nvr_${REC_B}_101`, start: START }],
];

for (const [method, path, body] of CONFLICTS) {
  test(`${method} ${path} refuses ${JSON.stringify(Object.keys(body))} for users and for the legacy principal`, async () => {
    // Arrange
    const user = harness();
    const legacy = harness();

    // Act
    const asUser = await send(user.routes, userContexts().contexts, method, path, body);
    const asLegacy = await send(legacy.routes, legacyContexts(), method, path, body);

    // Assert
    assert.equal(asUser.statusCode, 404);
    assert.deepEqual(user.acted, []);
    assert.equal(asLegacy.statusCode, 400);
    assert.equal(asLegacy.body.code, 'VALIDATION');
    assert.deepEqual(legacy.acted, []);
  });
}

test('every route that judges a camera in its body is paired above', () => {
  // Arrange
  const all = allAppRoutes();

  // Act
  const bodyRoutes = all.filter((r) => typeof r.access.resource === 'function' && r.access.resource.bodyCamera);
  const unpaired = bodyRoutes.filter((r) => !CASES.some(([method, path]) => r.method === method && r.pattern.test(path)));

  // Assert
  assert.equal(bodyRoutes.length, CASES.length);
  assert.deepEqual(unpaired.map((r) => `${r.method} ${r.pattern}`), []);
});

test('adding or testing a recorder is judged on the org: the handler does not read a site yet', async () => {
  // Arrange: a body naming a site the handler would ignore (it adds the recorder to the org).
  const all = allAppRoutes();
  const arg = { params: {}, url: new URL('http://localhost/api/nvrs'), req: bodyReq({ siteId: 's-1' }), context: { snap: { org: { id: 'o1' } } } };

  // Act
  const refs = await Promise.all(['/api/nvrs', '/api/nvrs/test'].map((path) => {
    const { resource } = all.find((r) => r.method === 'POST' && r.pattern.test(path)).access;
    return typeof resource === 'function' ? resource(arg) : resource;
  }));

  // Assert
  assert.deepEqual(refs, [{ type: 'org', orgId: 'o1' }, { type: 'org', orgId: 'o1' }]);
});
