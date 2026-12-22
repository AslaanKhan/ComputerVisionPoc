import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import {
  ORG, PLATFORM, bookmarkParam, cameraFromBody, cameraFromQuery, cameraFromStream, cameraParam, clipParam, evidenceParam,
  recorderParam,
} from '../src/web/resolvers.js';
import { readJson, readParsed } from '../src/web/http-utils.js';
import { BODY_CAMERA } from '../src/web/body-camera.js';
import { validateCalendarQuery } from '../src/recordings/validate.js';

const context = { snap: { org: { id: 'org-1' } } };
const arg = (extra = {}) => ({ params: {}, url: new URL('http://localhost/x'), req: null, context, ...extra });
/** A request whose body can be read once, like a real one. */
const bodyReq = (body) => Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), { headers: {} });

test('ORG is the active org; PLATFORM has no org resource', () => {
  assert.deepEqual(ORG(arg()), { type: 'org', orgId: 'org-1' });
  assert.equal(PLATFORM, null);
});

test('recorderParam reads the recorder id from the path', () => {
  assert.deepEqual(recorderParam('id')(arg({ params: { id: 'ab12cd34' } })), { type: 'recorder', orgId: 'org-1', recorderId: 'ab12cd34' });
});

test('cameraParam reads recorder and camera number from the path', () => {
  const ref = cameraParam('id', 'no')(arg({ params: { id: 'ab12cd34', no: '7' } }));
  assert.deepEqual(ref, { type: 'camera', orgId: 'org-1', recorderId: 'ab12cd34', cameraNo: 7 });
});

test('cameraFromStream takes the camera from a stream id (camera * 100 + stream)', () => {
  const ref = cameraFromStream('id', 'streamId')(arg({ params: { id: 'ab12cd34', streamId: '1202' } }));
  assert.equal(ref.cameraNo, 12);
  assert.equal(cameraFromStream('id', 'streamId')(arg({ params: { id: 'ab12cd34', streamId: '99' } })), null);
});

test('cameraFromQuery reads the camera with the handler\'s own query parser', () => {
  const at = (query) => cameraFromQuery('id', validateCalendarQuery)(arg({ params: { id: 'ab12cd34' }, url: new URL(`http://localhost/x?${query}`) }));
  assert.equal(at('camera=3&month=2026-12').cameraNo, 3);
  assert.equal(at('month=2026-12'), null);
  assert.equal(at('camera=0x10&month=2026-12'), null, 'the handler refuses 0x10, so it names nothing');
  assert.equal(at('camera=1e1&month=2026-12'), null);
});

test('cameraFromBody reads the body with the handler\'s parser and shares its answer', async () => {
  // Arrange
  const req = bodyReq({ camera: 4, start: '2026-12-21T10:00:00' });
  const spec = BODY_CAMERA.playback;

  // Act
  const ref = await cameraFromBody(spec)(arg({ params: { id: 'ab12cd34' }, req }));
  const handlerSees = await readParsed(req, spec.parse);

  // Assert
  assert.deepEqual(ref, { type: 'camera', orgId: 'org-1', recorderId: 'ab12cd34', cameraNo: 4 });
  assert.equal(handlerSees, await readParsed(req, spec.parse), 'one answer per request and parser');
  assert.equal(handlerSees.value.cameraNo, 4);
  assert.deepEqual(await readJson(req), { camera: 4, start: '2026-12-21T10:00:00' });
});

test('cameraFromBody: the path recorder is the only one, and a camera named twice names nothing', async () => {
  const at = (spec, body) => cameraFromBody(spec)(arg({ params: { id: 'aaaaaaaa' }, req: bodyReq(body) }));
  const start = '2026-12-21T10:00:00';
  assert.equal(await at(BODY_CAMERA.playback, { camera: 16, cameraNo: 1, start }), null);
  assert.equal(await at(BODY_CAMERA.playback, { cameraNo: 1, start }), null, 'playback reads camera, not cameraNo');
  assert.equal(await at(BODY_CAMERA.liveClip, { stream: 'nvr_bbbbbbbb_101', streamId: '1601' }), null);
  assert.equal((await at(BODY_CAMERA.liveClip, { streamId: '1601' })).recorderId, 'aaaaaaaa');
});

test('cameraFromBody finds recorder and camera in a bookmark or a stream name', async () => {
  const fromBody = await cameraFromBody(BODY_CAMERA.bookmark)(arg({ req: bodyReq({ nvrId: 'ab12cd34', cameraNo: 2, start: '2026-12-21T10:00:00' }) }));
  assert.deepEqual(fromBody, { type: 'camera', orgId: 'org-1', recorderId: 'ab12cd34', cameraNo: 2 });
  const fromStream = await cameraFromBody(BODY_CAMERA.liveReport)(arg({ req: bodyReq({ stream: 'nvr_ab12cd34_502', firstFrameMs: 10 }) }));
  assert.deepEqual(fromStream, { type: 'camera', orgId: 'org-1', recorderId: 'ab12cd34', cameraNo: 5 });
  assert.equal(await cameraFromBody(BODY_CAMERA.bookmark)(arg({ req: bodyReq({ note: 'x' }) })), null);
});

test('clipParam takes recorder and camera from the clip id', () => {
  const live = clipParam('clip')(arg({ params: { clip: 'live_ab12cd34_1202_20261221T100000_abc123' } }));
  const rec = clipParam('clip')(arg({ params: { clip: 'rec_ab12cd34_3_20261221T100000_abc123' } }));
  assert.deepEqual(live, { type: 'camera', orgId: 'org-1', recorderId: 'ab12cd34', cameraNo: 12 });
  assert.equal(rec.cameraNo, 3);
  assert.equal(clipParam('clip')(arg({ params: { clip: 'nope' } })), null);
});

test('evidenceParam and bookmarkParam look the row up and use its camera', async () => {
  const packs = { status: (id) => (id === 'ev_1' ? { nvrId: 'ab12cd34', cameraNo: 2 } : null) };
  const marks = { get: (id) => (id === 'b1' ? { nvrId: 'ab12cd34', cameraNo: 6 } : null) };
  assert.equal((await evidenceParam('pack', () => packs)(arg({ params: { pack: 'ev_1' } }))).cameraNo, 2);
  assert.equal(await evidenceParam('pack', () => packs)(arg({ params: { pack: 'ev_2' } })), null);
  assert.equal(await evidenceParam('pack', () => null)(arg({ params: { pack: 'ev_1' } })), null);
  assert.equal((await bookmarkParam('id', () => marks)(arg({ params: { id: 'b1' } }))).cameraNo, 6);
});
