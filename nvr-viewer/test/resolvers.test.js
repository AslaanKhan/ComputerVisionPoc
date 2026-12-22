import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import {
  ORG, PLATFORM, bookmarkParam, cameraFromBody, cameraFromQuery, cameraFromStream, cameraParam, clipParam, evidenceParam,
  recorderParam, siteFromBody,
} from '../src/web/resolvers.js';
import { readJson } from '../src/web/http-utils.js';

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

test('cameraFromQuery takes the camera from a query parameter', () => {
  const url = new URL('http://localhost/x?camera=3');
  assert.equal(cameraFromQuery('id', 'camera')(arg({ params: { id: 'ab12cd34' }, url })).cameraNo, 3);
  assert.equal(cameraFromQuery('id', 'camera')(arg({ params: { id: 'ab12cd34' } })), null);
});

test('cameraFromBody reads the body once and leaves it for the handler', async () => {
  // Arrange
  const req = bodyReq({ cameraNo: 4, start: 'x' });

  // Act
  const ref = await cameraFromBody({ recorder: 'id' })(arg({ params: { id: 'ab12cd34' }, req }));
  const again = await readJson(req);

  // Assert
  assert.deepEqual(ref, { type: 'camera', orgId: 'org-1', recorderId: 'ab12cd34', cameraNo: 4 });
  assert.deepEqual(again, { cameraNo: 4, start: 'x' });
});

test('cameraFromBody finds recorder and camera in the body or in a stream name', async () => {
  const fromBody = await cameraFromBody()(arg({ req: bodyReq({ nvrId: 'ab12cd34', cameraNo: 2 }) }));
  assert.deepEqual(fromBody, { type: 'camera', orgId: 'org-1', recorderId: 'ab12cd34', cameraNo: 2 });
  const fromStream = await cameraFromBody()(arg({ req: bodyReq({ stream: 'nvr_ab12cd34_502' }) }));
  assert.deepEqual(fromStream, { type: 'camera', orgId: 'org-1', recorderId: 'ab12cd34', cameraNo: 5 });
  const fromStreamId = await cameraFromBody({ recorder: 'id' })(arg({ params: { id: 'ab12cd34' }, req: bodyReq({ streamId: '301' }) }));
  assert.equal(fromStreamId.cameraNo, 3);
  assert.equal(await cameraFromBody()(arg({ req: bodyReq({ note: 'x' }) })), null);
});

test('siteFromBody names the body\'s site, or the org when none is given', async () => {
  assert.deepEqual(await siteFromBody()(arg({ req: bodyReq({ siteId: 's-1' }) })), { type: 'site', orgId: 'org-1', siteId: 's-1' });
  assert.deepEqual(await siteFromBody()(arg({ req: bodyReq({}) })), { type: 'org', orgId: 'org-1' });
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
