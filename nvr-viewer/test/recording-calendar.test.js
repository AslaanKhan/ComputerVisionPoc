// Month calendar of recordings: the CP Plus 0xa5/0xb6 frames (bytes from the KVMS capture of
// 21 Dec 2026), the Hikvision dailyDistribution XML, and the session's binary request. Loopback
// fakes only: nothing here reaches a recorder, the gateway or a VM.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildMonthQuery, cpplusDayHasRecording, daysInMonth, MONTH_REPLY_CMD, parseMonthReply, queryMonthDays,
} from '../src/cpplus/record-month.js';
import {
  buildDailyDistributionXml, dailyDistributionPath, hikvisionDayHasRecording, hikvisionMonthDays, parseDailyDistribution,
} from '../src/drivers/hikvision-calendar.js';
import { connectDirect } from '../src/cpplus/session.js';
import { IsapiError } from '../src/isapi/client.js';
import { startMockRecorder } from './helpers/cpplus-mock.js';

// Copied from the capture (conn 2): KVMS's requests for camera 2 and camera 1, December 2026,
// and the recorder's answer (the same for both): header, then 96 bytes with 1s at 10, 11, 20.
const KVMS_CAM2 = 'a50000000000000002ea070c0000000000000000010000000000000000000000';
const KVMS_CAM1 = 'a50000000000000001ea070c0000000000000000010000000000000000000000';
const REPLY_HEADER = 'b600007860000000000000000000000000000000000000000000000000000000';
const REPLY_PAYLOAD = `${'00'.repeat(10)}0101${'00'.repeat(8)}01${'00'.repeat(75)}`;
const DEC_2026 = Object.freeze({ year: 2026, month: 12 });
const quiet = { info() {}, warn() {}, error() {} };

const replyFrame = (payloadHex = REPLY_PAYLOAD) => Buffer.concat([Buffer.from(REPLY_HEADER, 'hex'), Buffer.from(payloadHex, 'hex')]);
const splitFrame = (buf) => ({ header: buf.subarray(0, 32), payload: buf.subarray(32) });

test('the month request is built byte for byte as KVMS sent it', () => {
  assert.equal(buildMonthQuery({ cameraNo: 2, ...DEC_2026 }).toString('hex'), KVMS_CAM2);
  assert.equal(buildMonthQuery({ cameraNo: 1, ...DEC_2026 }).toString('hex'), KVMS_CAM1);
  assert.equal(buildMonthQuery({ cameraNo: 16, year: 2027, month: 1 }).toString('hex').slice(16, 24), '10eb0701');
  for (const bad of [{ cameraNo: 0, ...DEC_2026 }, { cameraNo: 256, ...DEC_2026 }, { cameraNo: 1.5, ...DEC_2026 },
    { cameraNo: 1, year: 2026, month: 13 }, { cameraNo: 1, year: 1999, month: 1 }]) {
    assert.throws(() => buildMonthQuery(bad), TypeError, JSON.stringify(bad));
  }
});

test('the recorder answer reads as days 11, 12 and 21; anything else is not a month', () => {
  const reply = splitFrame(replyFrame());
  assert.equal(reply.payload.length, 96);
  assert.deepEqual(parseMonthReply(reply, DEC_2026), [11, 12, 21]);
  // Bytes past the month's last day are not days: February 2026 has 28.
  const feb = Buffer.alloc(96); feb[27] = 1; feb[28] = 1; feb[30] = 1;
  assert.deepEqual(parseMonthReply({ header: reply.header, payload: feb }, { year: 2026, month: 2 }), [28]);
  assert.equal(daysInMonth(2028, 2), 29);
  assert.equal(parseMonthReply({ header: reply.header, payload: Buffer.alloc(95) }, DEC_2026), null, 'wrong length');
  const other = Buffer.from(reply.header); other[0] = 0xb1;
  assert.equal(parseMonthReply({ header: other, payload: reply.payload }, DEC_2026), null, 'not a b6');
  assert.equal(parseMonthReply(null, DEC_2026), null);
});

test('over a real session (loopback fake recorder) the a5 frame goes out and b6 comes back', async () => {
  const mock = await startMockRecorder({ binaryReply: ({ header }) => (header[0] === 0xa5 ? replyFrame() : null) });
  const session = await connectDirect({ host: '127.0.0.1', port: mock.port, timeoutMs: 3000, logger: quiet });
  try {
    await session.login('user', 'not-a-real-password');
    const [two, one] = await Promise.all([
      queryMonthDays(session, { cameraNo: 2, ...DEC_2026 }),
      queryMonthDays(session, { cameraNo: 1, ...DEC_2026 }),
    ]);
    assert.deepEqual(two, [11, 12, 21]);
    assert.deepEqual(one, [11, 12, 21]);
    assert.deepEqual(mock.binaryFrames.map((f) => f.toString('hex')), [KVMS_CAM2, KVMS_CAM1], 'one at a time, in order');
    // The session still answers JSON-RPC as before.
    assert.equal((await session.rpc('global.keepAlive', { timeout: 300, active: false })).result, true);
  } finally {
    session.close();
    await mock.close();
  }
});

test('an answer that comes after its request gave up is not handed to the next request', async () => {
  let chain = Promise.resolve();
  let asked = 0;
  const mock = await startMockRecorder({
    binaryReply: ({ header }, write) => {
      if (header[0] !== 0xa5) return null;
      asked += 1;
      const payload = Buffer.alloc(96);
      payload[asked - 1] = 1; // the first answer says day 1, the second day 2
      const wait = asked === 1 ? 800 : 0; // a recorder answers in order: the second waits for the first
      chain = chain.then(() => new Promise((r) => setTimeout(r, wait)))
        .then(() => write(Buffer.concat([Buffer.from(REPLY_HEADER, 'hex'), payload])));
      return null;
    },
  });
  const session = await connectDirect({ host: '127.0.0.1', port: mock.port, timeoutMs: 600, logger: quiet });
  try {
    await session.login('user', 'not-a-real-password');
    await assert.rejects(session.binaryRequest(buildMonthQuery({ cameraNo: 1, ...DEC_2026 }), MONTH_REPLY_CMD), { code: 'TIMEOUT' });
    const second = await session.binaryRequest(buildMonthQuery({ cameraNo: 2, ...DEC_2026 }), MONTH_REPLY_CMD);
    assert.deepEqual(parseMonthReply(second, DEC_2026), [2]);
  } finally {
    session.close();
    await mock.close();
  }
});

test('a closed session refuses binary requests and fails the one waiting', async () => {
  const mock = await startMockRecorder({ binaryReply: () => null });
  const session = await connectDirect({ host: '127.0.0.1', port: mock.port, timeoutMs: 3000, logger: quiet });
  try {
    await session.login('user', 'not-a-real-password');
    const waiting = session.binaryRequest(buildMonthQuery({ cameraNo: 1, ...DEC_2026 }), MONTH_REPLY_CMD);
    session.close();
    await assert.rejects(waiting, { code: 'UNREACHABLE' });
    await assert.rejects(session.binaryRequest(buildMonthQuery({ cameraNo: 1, ...DEC_2026 }), MONTH_REPLY_CMD), { code: 'UNREACHABLE' });
  } finally {
    await mock.close();
  }
});

test('no answer in time means "ask day by day"; a closed session is an error', async () => {
  const silent = { binaryRequest: async () => { throw new IsapiError('TIMEOUT'); } };
  assert.equal(await queryMonthDays(silent, { cameraNo: 1, ...DEC_2026 }), null);
  assert.equal(await queryMonthDays({}, { cameraNo: 1, ...DEC_2026 }), null, 'a session without binary requests');
  assert.equal(await queryMonthDays({ binaryRequest: async () => splitFrame(replyFrame()) }, { cameraNo: 300, ...DEC_2026 }), null, 'camera past one byte');
  const gone = { binaryRequest: async () => { throw new IsapiError('UNREACHABLE'); } };
  await assert.rejects(queryMonthDays(gone, { cameraNo: 1, ...DEC_2026 }), { code: 'UNREACHABLE' });
  const garbage = { binaryRequest: async () => ({ header: Buffer.alloc(32, 0xb6), payload: Buffer.alloc(4) }) };
  assert.equal(await queryMonthDays(garbage, { cameraNo: 1, ...DEC_2026 }), null);
});

test('the CP Plus day check is the observed mediaFileFind sequence, one page at most', async () => {
  const sent = [];
  const session = {
    rpc: async (method, params) => {
      sent.push([method, params?.condition ?? params]);
      if (method === 'mediaFileFind.factory.create') return { result: 91 };
      if (method === 'mediaFileFind.findFile') {
        return params.condition.StartTime.startsWith('2026-12-21')
          ? { result: true } : { result: false, error: { code: 285409284 } };
      }
      if (method === 'mediaFileFind.findNextFile') {
        return { params: { found: 1, infos: [{ Channel: 1, StartTime: '2026-12-21 11:35:00', EndTime: '2026-12-21 12:56:25', Flags: ['Timing'] }] } };
      }
      return { result: true };
    },
  };
  const day = (d) => Date.UTC(2026, 11, d) / 1000;
  assert.equal(await cpplusDayHasRecording(session, { cameraNo: 2, from: day(21), to: day(21) + 86399 }), true);
  assert.deepEqual(sent.map((s) => s[0]), ['mediaFileFind.factory.create', 'mediaFileFind.findFile', 'mediaFileFind.findNextFile',
    'mediaFileFind.close', 'mediaFileFind.destroy']);
  assert.deepEqual(sent[1][1], {
    Channel: 1, EndTime: '2026-12-21 23:59:59', Flags: ['*'], StartTime: '2026-12-21 00:00:00', Types: ['dav'], VideoStream: 'Main',
  }, 'the condition KVMS sent for a day of camera 2');
  sent.length = 0;
  assert.equal(await cpplusDayHasRecording(session, { cameraNo: 2, from: day(20), to: day(20) + 86399 }), false);
  assert.deepEqual(sent.map((s) => s[0]), ['mediaFileFind.factory.create', 'mediaFileFind.findFile', 'mediaFileFind.destroy']);
});

const DAILY = `<?xml version="1.0" encoding="UTF-8"?>
<trackDailyDistribution version="2.0" xmlns="http://www.hikvision.com/ver20/XMLSchema">
<dayList>
<day><id>1</id><dayOfMonth>1</dayOfMonth><record>false</record><recordType></recordType></day>
<day><id>2</id><dayOfMonth>11</dayOfMonth><record>true</record><recordType>timing</recordType></day>
<day><id>3</id><dayOfMonth>21</dayOfMonth><record>TRUE</record><recordType>timing,motion</recordType></day>
<day><id>4</id><dayOfMonth>32</dayOfMonth><record>true</record></day>
<day><id>5</id><dayOfMonth>x</dayOfMonth><record>true</record></day>
</dayList>
</trackDailyDistribution>`;

test('Hikvision: the dailyDistribution body, path and answer', () => {
  assert.equal(buildDailyDistributionXml(DEC_2026),
    '<?xml version="1.0" encoding="UTF-8"?><trackDailyParam><year>2026</year><monthOfYear>12</monthOfYear></trackDailyParam>');
  assert.equal(dailyDistributionPath('501'), '/ISAPI/ContentMgmt/record/tracks/501/dailyDistribution');
  assert.throws(() => buildDailyDistributionXml({ year: 2026, month: 0 }), TypeError);
  assert.deepEqual(parseDailyDistribution(DAILY, DEC_2026), [11, 21]);
  assert.deepEqual(parseDailyDistribution('<trackDailyDistribution><dayList/></trackDailyDistribution>', DEC_2026), []);
  const one = '<trackDailyDistribution><dayList><day><dayOfMonth>5</dayOfMonth><record>true</record></day></dayList></trackDailyDistribution>';
  assert.deepEqual(parseDailyDistribution(one, DEC_2026), [5], 'a single day is not an array');
  assert.equal(parseDailyDistribution('<ResponseStatus><statusCode>4</statusCode></ResponseStatus>', DEC_2026), null);
  assert.equal(parseDailyDistribution('not xml <<<', DEC_2026), null);
});

test('Hikvision: camera 5 asks track 501; a refusal means "ask day by day", a lost link does not', async () => {
  const posted = [];
  const client = { postXml: async (path, xml) => { posted.push({ path, xml }); return { body: Buffer.from(DAILY) }; } };
  assert.deepEqual(await hikvisionMonthDays(client, { cameraNo: 5, ...DEC_2026 }), [11, 21]);
  assert.equal(posted[0].path, '/ISAPI/ContentMgmt/record/tracks/501/dailyDistribution');
  assert.equal(posted[0].xml, buildDailyDistributionXml(DEC_2026));
  for (const err of [new IsapiError('NOT_FOUND', undefined, 404), new IsapiError('FORBIDDEN', undefined, 403),
    new IsapiError('HTTP_ERROR', 'x', 400), new IsapiError('HTTP_ERROR', 'x', 405)]) {
    assert.equal(await hikvisionMonthDays({ postXml: async () => { throw err; } }, { cameraNo: 5, ...DEC_2026 }), null, err.message);
  }
  for (const code of ['UNREACHABLE', 'TIMEOUT', 'AUTH_FAILED']) {
    await assert.rejects(hikvisionMonthDays({ postXml: async () => { throw new IsapiError(code); } }, { cameraNo: 5, ...DEC_2026 }), { code });
  }
  assert.equal(await hikvisionMonthDays({ postXml: async () => ({ body: Buffer.from('<html>no</html>') }) }, { cameraNo: 5, ...DEC_2026 }), null);
});

test('Hikvision day check: one CMSearchDescription asking for a single main-stream result', async () => {
  const posted = [];
  const page = (strg, items) => `<CMSearchResult><responseStatus>true</responseStatus><responseStatusStrg>${strg}</responseStatusStrg>`
    + `<matchList>${items}</matchList></CMSearchResult>`;
  const match = '<searchMatchItem><trackID>201</trackID><timeSpan><startTime>2026-12-21T10:00:00Z</startTime><endTime>2026-12-21T11:00:00Z</endTime></timeSpan></searchMatchItem>';
  const client = { postXml: async (path, xml) => { posted.push({ path, xml }); return { body: posted.length === 1 ? page('MORE', match) : page('NO MATCHES', '') }; } };
  const from = Date.UTC(2026, 11, 21) / 1000;
  assert.equal(await hikvisionDayHasRecording(client, { cameraNo: 2, from, to: from + 86399 }), true);
  assert.equal(await hikvisionDayHasRecording(client, { cameraNo: 2, from, to: from + 86399 }), false);
  assert.equal(posted[0].path, '/ISAPI/ContentMgmt/search');
  assert.match(posted[0].xml, /<trackID>201<\/trackID>/);
  assert.match(posted[0].xml, /<maxResults>1<\/maxResults>/);
  const failing = { postXml: async () => ({ body: '<CMSearchResult><responseStatus>false</responseStatus></CMSearchResult>' }) };
  await assert.rejects(hikvisionDayHasRecording(failing, { cameraNo: 2, from, to: from + 86399 }), { code: 'BAD_RESPONSE' });
});

test('an answer that never came stops being waited for after one more timeout', async () => {
  const mock = await startMockRecorder({
    binaryReply: ({ header }) => {
      if (header[0] !== 0xa5) return null;
      if (header[8] === 1) return null; // camera 1: the recorder never answers
      return replyFrame();
    },
  });
  const session = await connectDirect({ host: '127.0.0.1', port: mock.port, timeoutMs: 300, logger: quiet });
  try {
    await session.login('user', 'not-a-real-password');
    await assert.rejects(session.binaryRequest(buildMonthQuery({ cameraNo: 1, ...DEC_2026 }), MONTH_REPLY_CMD), { code: 'TIMEOUT' });
    await new Promise((r) => setTimeout(r, 350));
    const reply = await session.binaryRequest(buildMonthQuery({ cameraNo: 2, ...DEC_2026 }), MONTH_REPLY_CMD);
    assert.deepEqual(parseMonthReply(reply, DEC_2026), [11, 12, 21]);
  } finally {
    session.close();
    await mock.close();
  }
});
