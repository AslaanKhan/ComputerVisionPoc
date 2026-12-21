// Event history: the recorders' own logs (CP Plus log.* over the session, Hikvision logSearch over
// ISAPI), event recordings for Hikvision, and the route. Fakes only; no recorder is contacted.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { categoryOf, humanize, EVENT_FILTERS } from '../src/events/categories.js';
import { joinStartEnd } from '../src/events/pair.js';
import { cleanText, readCpplusLog, toCpplusEvent, CP_LOG_PAGE } from '../src/events/cpplus-log.js';
import { buildLogSearchXml, parseLogSearch, readHikvisionLog, LOG_SEARCH_PATH } from '../src/events/hikvision-log.js';
import { cpplusEvents, hikvisionEvents } from '../src/events/search.js';
import { validateEventsQuery } from '../src/events/validate.js';
import { parseClock } from '../src/recordings/clock.js';
import { IsapiError } from '../src/isapi/client.js';
import { createApp } from '../src/app.js';
import { createStore } from '../src/store.js';
import { CONFIG } from '../src/config.js';
import { HK_LOG_PAGE_XML, HK_LOG_MORE_XML, HK_LOG_LAST_XML, HK_LOG_NONE_XML, CP_LOG_ITEMS } from './helpers/event-fixtures.js';

const FROM = parseClock('2026-12-21T00:00:00');
const TO = parseClock('2026-12-21T23:59:59');
const at = (clock) => parseClock(clock);

test('categories: names from both brands land on the same kinds', () => {
  assert.equal(categoryOf('motionStart'), 'motion');
  assert.equal(categoryOf('Motion Detection'), 'motion');
  assert.equal(categoryOf('videoLoss'), 'video-loss');
  assert.equal(categoryOf('Over Temperature'), 'temperature');
  assert.equal(categoryOf('Temperature Alarm'), 'temperature');
  assert.equal(categoryOf('hdFull'), 'disk');
  assert.equal(categoryOf('illegalAccess'), 'login');
  assert.equal(categoryOf('User logged in'), 'login');
  assert.equal(categoryOf('Session Brute Force Attack'), 'login');
  assert.equal(categoryOf('Save Config'), 'config');
  assert.equal(categoryOf('lineDetectionStart'), 'smart');
  assert.equal(categoryOf('alarmIn'), 'alarm');
  assert.equal(categoryOf('ipcDisconnect'), 'network');
  assert.equal(categoryOf('Remote Info'), 'network');
  assert.equal(categoryOf('Reboot'), 'system');
  assert.equal(categoryOf('Shutdown'), 'system');
  assert.equal(categoryOf(''), 'other');
  assert.equal(categoryOf('somethingNew'), 'other');
  assert.equal(humanize('motionStart'), 'Motion start');
  assert.equal(humanize('Over Temperature'), 'Over temperature');
});

test('a start and the next matching end become one event; lone ends and starts stay', () => {
  const e = (time, phase, key) => ({ time, end: null, category: 'motion', label: 'M', cameraNo: 1, detail: '', source: 'log', phase, key });
  const out = joinStartEnd([e(5, 'end', 'a'), e(10, 'start', 'a'), e(12, 'start', 'b'), e(20, 'end', 'a'), e(30, 'start', 'a')]);
  assert.deepEqual(out.map((x) => [x.time, x.end]), [[5, null], [10, 20], [12, null], [30, null]]);
  assert.equal('phase' in out[1], false);
  assert.equal('key' in out[1], false);
});

test('CP log text: the broken degree sign and stray bytes are cleaned', () => {
  assert.equal(cleanText('80.00 \u00e2\u0084\u0083'), '80.00 °C');
  assert.equal(cleanText('80.00 ℃'), '80.00 °C');
  assert.equal(cleanText('Session Brute Force Attack\u00c2\u00a0'), 'Session Brute Force Attack');
});

test('CP log items become events with camera, kind and start/end', () => {
  const [motion, temp, login] = CP_LOG_ITEMS.map(toCpplusEvent);
  assert.equal(motion.time, at('2026-12-21T11:35:01'));
  assert.equal(motion.category, 'motion');
  assert.equal(motion.cameraNo, 1);
  assert.equal(motion.phase, 'start');
  assert.equal(motion.label, 'Motion Detection');
  assert.equal(temp.category, 'temperature');
  assert.equal(temp.cameraNo, null);
  assert.equal(temp.detail, 'Location: CPU · Temperature: 80.00 °C');
  assert.equal(login.category, 'login');
  assert.equal(login.label, 'User logged in');
  assert.match(login.detail, /Username: admin/);
  assert.equal(toCpplusEvent({ Time: 'yesterday', Type: 'x' }), null);
});

/** A fake CP Plus session answering the PROVEN log sequence; records every call. */
function fakeCpSession(items, { refuseStart = false } = {}) {
  const calls = [];
  return {
    calls,
    rpc: async (method, params) => {
      calls.push({ method, params });
      if (method === 'log.startFind') return refuseStart ? { error: { code: 1, message: 'no' } } : { result: true, params: { token: 7 } };
      if (method === 'log.doSeekFind') return { result: true, params: { found: 0, items: items.slice(params.offset, params.offset + params.count) } };
      if (method === 'log.stopFind') return { result: true };
      throw new Error(`unexpected method ${method}`);
    },
  };
}

test('CP log: exactly startFind, doSeekFind pages of 100, stopFind, with the proven parameters', async () => {
  // Arrange: 150 entries -> two pages
  const items = Array.from({ length: 150 }, (_, i) => ({ ...CP_LOG_ITEMS[0], Time: '2026-12-21 11:35:01', n: i }));
  const session = fakeCpSession(items);
  // Act
  const found = await readCpplusLog(session, { from: FROM, to: TO });
  // Assert
  assert.equal(found.items.length, 150);
  assert.equal(found.truncated, false);
  assert.deepEqual(session.calls.map((c) => c.method), ['log.startFind', 'log.doSeekFind', 'log.doSeekFind', 'log.stopFind']);
  assert.deepEqual(session.calls[0].params, {
    condition: { StartTime: '2026-12-21 00:00:00', EndTime: '2026-12-21 23:59:59', Translate: true, Order: 'Ascent' },
  });
  assert.deepEqual(session.calls[1].params, { token: 7, offset: 0, count: CP_LOG_PAGE });
  assert.deepEqual(session.calls[2].params, { token: 7, offset: 100, count: CP_LOG_PAGE });
  assert.deepEqual(session.calls[3].params, { token: 7 });
});

test('CP log: a busy day stops at the cap and still closes the search; a refused start sends nothing more', async () => {
  const session = fakeCpSession(Array.from({ length: 500 }, () => CP_LOG_ITEMS[0]));
  const found = await readCpplusLog(session, { from: FROM, to: TO, maxEntries: 200 });
  assert.equal(found.items.length, 200);
  assert.equal(found.truncated, true);
  assert.equal(session.calls.at(-1).method, 'log.stopFind');
  const refused = fakeCpSession([], { refuseStart: true });
  await assert.rejects(readCpplusLog(refused, { from: FROM, to: TO }), (err) => err.code === 'BAD_RESPONSE');
  assert.deepEqual(refused.calls.map((c) => c.method), ['log.startFind']);
});

test('CP events: motion starts and ends are joined, filtered by kind and camera', async () => {
  const session = fakeCpSession(CP_LOG_ITEMS);
  const all = await cpplusEvents(session, { from: FROM, to: TO, filter: 'all', cameraNos: null });
  assert.deepEqual(all.events.map((e) => [e.category, e.end !== null]), [['motion', true], ['temperature', false]]);
  assert.equal(all.events[0].end, at('2026-12-21T11:35:11'));
  const access = await cpplusEvents(fakeCpSession(CP_LOG_ITEMS), { from: FROM, to: TO, filter: 'access', cameraNos: null });
  assert.deepEqual(access.events.map((e) => e.category), ['login']);
  const cam2 = await cpplusEvents(fakeCpSession(CP_LOG_ITEMS), { from: FROM, to: TO, filter: 'all', cameraNos: [2] });
  assert.equal(cam2.events.length, 0);
});

test('HK log search body: typed metaId, the day on the recorder clock, paging', () => {
  const xml = buildLogSearchXml({ searchId: 'ID', logType: 'Alarm', from: FROM, to: TO, position: 100, maxResults: 100 });
  assert.match(xml, /<metaId>log\.std-cgi\.com\/Alarm<\/metaId>/);
  assert.match(xml, /<startTime>2026-12-21T00:00:00Z<\/startTime><endTime>2026-12-21T23:59:59Z<\/endTime>/);
  assert.match(xml, /<searchResultPostion>100<\/searchResultPostion>/);
  assert.match(buildLogSearchXml({ searchId: 'ID', from: FROM, to: TO, position: 0, maxResults: 1 }), /<metaId>log\.std-cgi\.com<\/metaId>/);
});

test('HK log answers are parsed defensively', () => {
  const page = parseLogSearch(HK_LOG_PAGE_XML);
  assert.equal(page.status, 'OK');
  assert.equal(page.count, 4, 'the item without a time is counted for paging');
  assert.equal(page.items.length, 3);
  assert.deepEqual(page.items[0], { major: 'Alarm', minor: 'motionStart', time: at('2026-12-21T10:15:00'), channel: 3, user: '', ip: '', info: '' });
  assert.equal(page.items[2].major, 'Exception');
  assert.equal(page.items[2].channel, 5, 'chanNo is read too');
  assert.deepEqual(parseLogSearch('<nope/>'), { status: 'FAILED', count: 0, items: [] });
});

/** A fake ISAPI client: answers log searches from a list of pages, records record searches. */
function fakeHkClient(pages, { refuseTyped = false, recordings = null } = {}) {
  const posts = [];
  return {
    posts,
    postXml: async (p, xml) => {
      posts.push({ path: p, xml });
      if (p === LOG_SEARCH_PATH) {
        if (refuseTyped && /log\.std-cgi\.com\/\w+/.test(xml)) throw new IsapiError('HTTP_ERROR', 'bad xml', 400);
        return { body: pages.shift() ?? HK_LOG_NONE_XML };
      }
      return { body: recordings ?? '<CMSearchResult><responseStatusStrg>NO MATCHES</responseStatusStrg></CMSearchResult>' };
    },
  };
}

test('HK log: pages until the recorder says there is no more, per asked log type', async () => {
  const client = fakeHkClient([HK_LOG_MORE_XML, HK_LOG_LAST_XML]);
  const found = await readHikvisionLog(client, { logTypes: ['Alarm'], from: FROM, to: TO });
  assert.equal(client.posts.length, 2);
  assert.match(client.posts[1].xml, /<searchResultPostion>1<\/searchResultPostion>/);
  assert.equal(found.items.length, 2);
});

test('HK log: firmware that ignore the asked type still give only that type', async () => {
  const client = fakeHkClient([HK_LOG_PAGE_XML, HK_LOG_PAGE_XML]);
  const found = await readHikvisionLog(client, { logTypes: ['Alarm', 'Exception'], from: FROM, to: TO });
  assert.deepEqual(found.items.map((i) => i.major), ['Alarm', 'Alarm', 'Exception']);
});

test('HK log: firmware that refuses the typed search gets the whole log, kept to the asked types', async () => {
  const client = fakeHkClient([HK_LOG_PAGE_XML], { refuseTyped: true });
  const found = await readHikvisionLog(client, { logTypes: ['Alarm'], from: FROM, to: TO });
  assert.deepEqual(found.items.map((i) => i.major), ['Alarm', 'Alarm']);
});

test('HK events: log motion joined, event recordings added for chosen cameras only', async () => {
  // Arrange
  const recordings = '<CMSearchResult><responseStatusStrg>OK</responseStatusStrg><matchList>'
    + '<searchMatchItem><trackID>301</trackID><timeSpan><startTime>2026-12-21T12:00:00Z</startTime><endTime>2026-12-21T12:01:00Z</endTime></timeSpan>'
    + '<metadataMatches><metadataDescriptor>recordType.meta.hikvision.com/motion</metadataDescriptor></metadataMatches></searchMatchItem>'
    + '<searchMatchItem><trackID>301</trackID><timeSpan><startTime>2026-12-21T13:00:00Z</startTime><endTime>2026-12-21T14:00:00Z</endTime></timeSpan>'
    + '<metadataMatches><metadataDescriptor>recordType.meta.hikvision.com/timing</metadataDescriptor></metadataMatches></searchMatchItem>'
    + '</matchList></CMSearchResult>';
  const everyCamera = await hikvisionEvents(fakeHkClient([HK_LOG_PAGE_XML, HK_LOG_PAGE_XML]), { from: FROM, to: TO, filter: 'all', cameraNos: null });
  const camera3 = fakeHkClient([HK_LOG_PAGE_XML], { recordings });
  // Act
  const one = await hikvisionEvents(camera3, { from: FROM, to: TO, filter: 'motion', cameraNos: [3] });
  // Assert
  assert.deepEqual(everyCamera.events.map((e) => [e.label, e.cameraNo, e.end !== null]), [['Motion', 3, true], ['Video loss', 5, false]]);
  assert.match(everyCamera.notes[0], /Choose a camera/);
  assert.deepEqual(one.events.map((e) => [e.source, e.label]), [['log', 'Motion'], ['recording', 'Motion recording']]);
  assert.equal(camera3.posts.filter((p) => p.path === '/ISAPI/ContentMgmt/search').length, 1);
  assert.ok(EVENT_FILTERS.motion.hkLogTypes.includes('Alarm'));
});

test('events query: times, one day at most, known kinds, optional cameras', () => {
  const q = (s) => validateEventsQuery(new URLSearchParams(s));
  const DAY = 'from=2026-12-21T00:00:00&to=2026-12-21T23:59:59';
  assert.deepEqual(q(DAY).value, { from: FROM, to: TO, filter: 'all', cameraNos: null });
  assert.deepEqual(q(`${DAY}&type=motion&camera=2,3`).value.cameraNos, [2, 3]);
  assert.match(q(`${DAY}&type=everything`).error, /kind/);
  assert.match(q(`${DAY}&camera=x`).error, /camera/);
  assert.match(q('from=2026-12-20T00:00:00&to=2026-12-21T23:59:59').error, /one day/);
  assert.match(q('from=x&to=y').error, /times like/);
});

let app; let base; let nvrId; let service;
before(async () => {
  service = {
    recordingSupport: async () => ({ search: true, playback: true }),
    searchEvents: async (nvr, q) => {
      service.lastQuery = q;
      return { truncated: false, notes: [], events: [{ time: q.from + 60, end: q.from + 70, category: 'motion', label: 'Motion', cameraNo: 2, detail: '', source: 'log' }] };
    },
    forget() {},
  };
  const store = await createStore(path.join(await mkdtemp(path.join(tmpdir(), 'nvr-ev-')), 'nvrs.json'));
  nvrId = (await store.add({ name: 'Office', vendor: 'hikvision', host: '', registrationId: 'J1', httpPort: 80, rtspPort: 554, useHttps: false, username: '', password: '' })).id;
  app = createApp({ store, service, media: { status: () => ({ running: false }) }, publicDir: CONFIG.publicDir, logger: { info() {}, warn() {}, error() {} } });
  await new Promise((r) => app.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${app.address().port}`;
});
after(async () => { await new Promise((r) => app.close(r)); });

test('GET events answers on the recorder clock and checks its input', async () => {
  const res = await fetch(`${base}/api/nvrs/${nvrId}/events?from=2026-12-21T00:00:00&to=2026-12-21T23:59:59&type=motion&camera=2`);
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.deepEqual(body.data.events[0], { time: '2026-12-21T00:01:00', end: '2026-12-21T00:01:10', category: 'motion', label: 'Motion', cameraNo: 2, detail: '', source: 'log' });
  assert.equal(body.data.playback, true);
  assert.deepEqual(service.lastQuery.cameraNos, [2]);
  assert.equal((await fetch(`${base}/api/nvrs/${nvrId}/events?from=x`)).status, 400);
  assert.equal((await fetch(`${base}/api/nvrs/ffffffff/events?from=2026-12-21T00:00:00&to=2026-12-21T23:59:59`)).status, 404);
});
