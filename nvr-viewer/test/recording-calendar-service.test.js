// Month calendar of recordings on the server: caching, the day-by-day fallback, the service for
// both brands (in-memory fakes) and the route. Nothing here reaches a recorder or the gateway.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  createRecordingCalendar, CURRENT_MONTH_KEEP_MS, FAST_REFUSED_KEEP_MS, PAST_MONTH_KEEP_MS,
} from '../src/recordings/calendar.js';
import { validateCalendarQuery } from '../src/recordings/validate.js';
import { createNvrService } from '../src/nvr-service.js';
import { createApp } from '../src/app.js';
import { createStore } from '../src/store.js';
import { CONFIG } from '../src/config.js';
import { IsapiError } from '../src/isapi/client.js';

const TODAY = Object.freeze({ year: 2026, month: 12, day: 21 });
const dayOf = (secs) => new Date(secs * 1000).getUTCDate();

/** A clock the test moves, and a calendar that reads it. */
function setup() {
  const clock = { ms: 1_000_000 };
  const calendar = createRecordingCalendar({ now: () => clock.ms, today: () => TODAY });
  return { clock, calendar };
}

/** A brand source whose fast answer and recorded days the test sets. */
function fakeSource({ fast = [11, 12, 21], recorded = new Set([3, 21]) } = {}) {
  const log = { connects: 0, fast: 0, dayChecks: [] };
  const connect = async () => {
    log.connects += 1;
    return {
      fast: async () => { log.fast += 1; return typeof fast === 'function' ? fast() : fast; },
      dayHas: async ({ from }) => { log.dayChecks.push(dayOf(from)); return recorded.has(dayOf(from)); },
    };
  };
  return { log, connect };
}

const ask = (calendar, connect, month, extra = {}) => calendar.month({ recorder: 'aa11bb22:v1', cameraNo: 2, year: 2026, month, ...extra }, connect);

test('the fast answer is used and kept: a past month for hours, the current month for minutes', async () => {
  const { clock, calendar } = setup();
  const { log, connect } = fakeSource();
  assert.deepEqual(await ask(calendar, connect, 11), { days: [11, 12, 21], source: 'fast', cached: false });
  assert.deepEqual(await ask(calendar, connect, 11), { days: [11, 12, 21], source: 'fast', cached: true });
  await ask(calendar, connect, 12);
  assert.equal(log.connects, 2, 'the recorder is only opened when the answer is not kept');
  clock.ms += CURRENT_MONTH_KEEP_MS + 1;
  assert.equal((await ask(calendar, connect, 12)).cached, false, 'the current month is asked again after minutes');
  assert.equal((await ask(calendar, connect, 11)).cached, true, 'a past month is still kept');
  clock.ms += PAST_MONTH_KEEP_MS;
  assert.equal((await ask(calendar, connect, 11)).cached, false);
});

test('when the fast way is refused, each day up to today is searched once and kept', async () => {
  const { clock, calendar } = setup();
  const { log, connect } = fakeSource({ fast: null });
  const answer = await ask(calendar, connect, 12);
  assert.deepEqual(answer, { days: [3, 21], source: 'fallback', cached: false });
  assert.deepEqual(log.dayChecks, Array.from({ length: 21 }, (_, i) => i + 1), 'no day after today');
  log.dayChecks.length = 0;
  clock.ms += CURRENT_MONTH_KEEP_MS + 1;
  const again = await ask(calendar, connect, 12);
  assert.equal(again.source, 'fallback');
  assert.deepEqual(log.dayChecks, [21], 'only today is searched again; past days are kept');
  assert.equal(log.fast, 1, 'a recorder that refused is not asked the fast way again for a while');
  clock.ms += FAST_REFUSED_KEEP_MS;
  await ask(calendar, connect, 12);
  assert.equal(log.fast, 2);
  log.dayChecks.length = 0;
  await ask(calendar, connect, 11);
  assert.equal(log.dayChecks.length, 30, 'a past month: every day');
});

test('callers asking the same month at once share one lookup; months after today are not searched', async () => {
  const { calendar } = setup();
  let release;
  const gate = new Promise((r) => { release = r; });
  const { log, connect } = fakeSource({ fast: () => gate.then(() => [5]) });
  const both = Promise.all([ask(calendar, connect, 12), ask(calendar, connect, 12)]);
  release();
  const [a, b] = await both;
  assert.deepEqual(a.days, [5]);
  assert.deepEqual(b.days, [5]);
  assert.equal(log.connects, 1);
  const { log: later, connect: laterConnect } = fakeSource({ fast: null });
  assert.deepEqual((await calendar.month({ recorder: 'x:1', cameraNo: 1, year: 2027, month: 1 }, laterConnect)).days, []);
  assert.deepEqual(later.dayChecks, []);
});

test('a lookup stops when every caller left; errors are not kept', async () => {
  const { calendar } = setup();
  const controller = new AbortController();
  const { log, connect } = fakeSource({ fast: null, recorded: new Set() });
  const slowConnect = async () => {
    const source = await connect();
    return { ...source, dayHas: async (q) => { if (log.dayChecks.length === 2) controller.abort(); return source.dayHas(q); } };
  };
  await assert.rejects(ask(calendar, slowConnect, 11, { signal: controller.signal }), { code: 'CANCELLED' });
  await new Promise((r) => setImmediate(r));
  assert.ok(log.dayChecks.length < 30, `stopped after ${log.dayChecks.length} days`);
  let fail = true;
  const flaky = async () => { if (fail) throw new IsapiError('UNREACHABLE'); return connect(); };
  await assert.rejects(ask(calendar, flaky, 10), { code: 'UNREACHABLE' });
  fail = false;
  assert.equal((await ask(calendar, flaky, 10)).cached, false, 'the failure was not kept');
  calendar.forget('aa11bb22');
  assert.equal((await ask(calendar, flaky, 10)).cached, false, 'forgotten with its recorder');
});

test('calendar requests are checked: one camera, a month like 2026-12, not after this month', () => {
  const now = new Date(2026, 11, 21, 12);
  const q = (s) => validateCalendarQuery(new URLSearchParams(s), now);
  assert.deepEqual(q('camera=2&month=2026-12').value, { cameraNo: 2, year: 2026, month: 12 });
  assert.deepEqual(q('camera=256&month=2020-01').value, { cameraNo: 256, year: 2020, month: 1 });
  for (const bad of ['month=2026-12', 'camera=0&month=2026-12', 'camera=1,2&month=2026-12', 'camera=x&month=2026-12', 'camera=257&month=2026-12']) {
    assert.match(q(bad).error, /one camera/, bad);
  }
  for (const bad of ['camera=1', 'camera=1&month=2026-13', 'camera=1&month=2026-1', 'camera=1&month=1999-12', 'camera=1&month=2026-12-01']) {
    assert.match(q(bad).error, /2026-12/, bad);
  }
  assert.match(q('camera=1&month=2027-02').error, /not started/);
  assert.ok(validateCalendarQuery(new URLSearchParams('camera=1&month=2027-01'), new Date(2026, 11, 31, 12)).value, 'a day ahead is allowed');
});

// ---- the service, for both brands (fakes only) ----
const CPPLUS = Object.freeze({
  id: '3c4d5e6f', updatedAt: 't1', host: '', httpPort: 80, rtspPort: 554, username: '', password: '', vendor: 'cpplus', registrationId: 'CP1',
});
const ISUP = Object.freeze({ ...CPPLUS, id: '1a2b3c4d', vendor: 'hikvision', registrationId: 'J13218363' });
const noDirect = () => { throw new Error('must not dial a recorder directly'); };
const noCpplus = { registeredSession: () => null, acquire: noDirect, openOnce: noDirect, release() {}, dropSession: () => 'session' };
const calendarAt = (today) => createRecordingCalendar({ today: () => today });

test('CP Plus: the month comes from the a5 frame on the recorder session', async () => {
  const frames = [];
  const header = Buffer.alloc(32);
  header[0] = 0xb6;
  header.writeUInt32LE(96, 4);
  const payload = Buffer.alloc(96);
  payload[20] = 1;
  const reply = { header, payload };
  const session = { binaryRequest: async (frame, cmd) => { frames.push([frame.toString('hex'), cmd]); return reply; }, rpc: noDirect };
  const service = createNvrService({
    clientFactory: noDirect, cpplus: { ...noCpplus, acquire: async () => session }, isup: { enabled: false }, calendar: calendarAt(TODAY),
  });
  const answer = await service.recordingCalendar(CPPLUS, { cameraNo: 2, year: 2026, month: 12 });
  assert.deepEqual(answer, { days: [21], source: 'fast', cached: false });
  assert.deepEqual(frames, [['a50000000000000002ea070c0000000000000000010000000000000000000000', 0xb6]]);
});

test('CP Plus: without an answer to a5, each day is searched with mediaFileFind', async () => {
  const methods = [];
  const session = {
    binaryRequest: async () => { throw new IsapiError('TIMEOUT'); },
    rpc: async (method, params) => {
      methods.push(method);
      if (method === 'mediaFileFind.factory.create') return { result: 5 };
      if (method === 'mediaFileFind.findFile') {
        return params.condition.StartTime === '2026-12-02 00:00:00' ? { result: true } : { result: false, error: { code: 285409284 } };
      }
      if (method === 'mediaFileFind.findNextFile') {
        return { params: { found: 1, infos: [{ StartTime: '2026-12-02 08:00:00', EndTime: '2026-12-02 09:00:00' }] } };
      }
      return { result: true };
    },
  };
  const service = createNvrService({
    clientFactory: noDirect, cpplus: { ...noCpplus, acquire: async () => session }, isup: { enabled: false },
    calendar: calendarAt({ year: 2026, month: 12, day: 3 }),
  });
  assert.deepEqual(await service.recordingCalendar(CPPLUS, { cameraNo: 1, year: 2026, month: 12 }), { days: [2], source: 'fallback', cached: false });
  assert.equal(methods.filter((m) => m === 'mediaFileFind.factory.create').length, 3, 'days 1 to 3');
  assert.equal(methods.filter((m) => m === 'mediaFileFind.destroy').length, 3, 'every search is destroyed');
});

const fakeGateway = (postXml) => ({
  enabled: true, isConnected: async () => true, playbackReady: async () => true, clientFor: () => ({ postXml }),
});

test('Hikvision over ISUP: dailyDistribution through the gateway tunnel, day searches when refused', async () => {
  const posted = [];
  const daily = '<trackDailyDistribution><dayList><day><dayOfMonth>21</dayOfMonth><record>true</record></day></dayList></trackDailyDistribution>';
  const fast = createNvrService({
    clientFactory: noDirect, cpplus: noCpplus, calendar: calendarAt(TODAY),
    isup: fakeGateway(async (p, xml) => { posted.push(p); return { body: Buffer.from(daily) }; }),
  });
  assert.deepEqual(await fast.recordingCalendar(ISUP, { cameraNo: 3, year: 2026, month: 12 }), { days: [21], source: 'fast', cached: false });
  assert.deepEqual(posted, ['/ISAPI/ContentMgmt/record/tracks/301/dailyDistribution']);

  posted.length = 0;
  const empty = '<CMSearchResult><responseStatus>true</responseStatus><responseStatusStrg>NO MATCHES</responseStatusStrg></CMSearchResult>';
  const refused = createNvrService({
    clientFactory: noDirect, cpplus: noCpplus, calendar: calendarAt({ year: 2026, month: 12, day: 2 }),
    isup: fakeGateway(async (p) => {
      posted.push(p);
      if (p.includes('dailyDistribution')) throw new IsapiError('NOT_FOUND', undefined, 404);
      return { body: Buffer.from(empty) };
    }),
  });
  assert.deepEqual(await refused.recordingCalendar(ISUP, { cameraNo: 3, year: 2026, month: 12 }), { days: [], source: 'fallback', cached: false });
  assert.deepEqual(posted, ['/ISAPI/ContentMgmt/record/tracks/301/dailyDistribution', '/ISAPI/ContentMgmt/search', '/ISAPI/ContentMgmt/search']);
});

// ---- the route ----
test('GET recordings/calendar answers days and source, and refuses bad input and unknown recorders', async () => {
  const asked = [];
  const service = {
    support: { search: true, playback: true },
    recordingSupport: async () => service.support,
    recordingCalendar: async (nvr, q) => {
      asked.push(q);
      if (q.cameraNo === 9) throw new IsapiError('UNREACHABLE');
      return { days: [11, 12, 21], source: 'fallback', cached: false };
    },
    forget() {},
  };
  const store = await createStore(path.join(await mkdtemp(path.join(tmpdir(), 'nvr-cal-')), 'nvrs.json'));
  const nvrId = (await store.add({ name: 'Office', vendor: 'hikvision', host: '', registrationId: 'J1', httpPort: 80, rtspPort: 554, useHttps: false, username: '', password: '' })).id;
  const media = { status: () => ({ running: true, reason: '', url: '/media' }), target: () => null };
  const app = createApp({ store, service, media, publicDir: CONFIG.publicDir, logger: { info() {}, warn() {}, error() {} } });
  await new Promise((r) => app.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.address().port}/api/nvrs`;
  const get = async (url) => { const res = await fetch(base + url); return { status: res.status, body: await res.json() }; };
  try {
    const ok = await get(`/${nvrId}/recordings/calendar?camera=2&month=2026-11`);
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.body.data, { camera: 2, month: '2026-11', days: [11, 12, 21], source: 'fallback', cached: false });
    assert.equal(asked[0].cameraNo, 2);
    assert.equal(asked[0].year, 2026);
    assert.equal(asked[0].month, 11);
    assert.ok(asked[0].signal instanceof AbortSignal);
    assert.equal((await get(`/${nvrId}/recordings/calendar?camera=2&month=nope`)).status, 400);
    assert.equal((await get(`/${nvrId}/recordings/calendar?camera=1,2&month=2026-11`)).status, 400);
    assert.equal((await get(`/${nvrId}/recordings/calendar?camera=1&month=2999-01`)).status, 400);
    assert.equal((await get(`/ffffffff/recordings/calendar?camera=1&month=2026-11`)).status, 404);
    const lost = await get(`/${nvrId}/recordings/calendar?camera=9&month=2026-11`);
    assert.equal(lost.status, 504);
    assert.equal(lost.body.code, 'UNREACHABLE');
    service.support = { search: false, playback: false };
    assert.equal((await get(`/${nvrId}/recordings/calendar?camera=1&month=2026-11`)).status, 409);
    const cross = await new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port: app.address().port, path: `/api/nvrs/${nvrId}/recordings/calendar?camera=1&month=2026-11`, headers: { Host: 'evil.example' } },
        (res) => { res.resume(); resolve(res.statusCode); }).on('error', reject);
    });
    assert.equal(cross, 403, 'the usual Host guard applies');
  } finally {
    await new Promise((r) => app.close(r));
  }
});
