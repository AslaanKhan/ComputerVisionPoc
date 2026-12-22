import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildRecordSearchXml, mergeSpans, parseRecordSearch, recordTypeOf,
} from '../src/isapi/record-search.js';
import { clockSecondsAt, compactClock, formatClock, parseClock, parseDeviceStamp } from '../src/recordings/clock.js';
import { playbackRtspPath, searchRecordings, trackIdOf } from '../src/drivers/hikvision-recordings.js';
import { IsapiError } from '../src/isapi/client.js';

const at = (clock) => parseClock(clock);

/** A CMSearchResult page like the DS-7632NI-K2 sends. */
const resultXml = ({ status = 'OK', items = [] } = {}) => `<?xml version="1.0" encoding="UTF-8"?>
<CMSearchResult version="2.0" xmlns="http://www.hikvision.com/ver20/XMLSchema">
<searchID>{X}</searchID><responseStatus>true</responseStatus><responseStatusStrg>${status}</responseStatusStrg>
<numOfMatches>${items.length}</numOfMatches>
${items.length ? `<matchList>${items.map(([start, end, type]) => `<searchMatchItem><sourceID>{S}</sourceID><trackID>501</trackID>
<timeSpan><startTime>${start}</startTime><endTime>${end}</endTime></timeSpan>
<mediaSegmentDescriptor><contentType>video</contentType><codecType>H.265</codecType>
<playbackURI>rtsp://192.168.3.2/Streaming/tracks/501/?starttime=20261221T000000Z&amp;endtime=20261221T010000Z</playbackURI></mediaSegmentDescriptor>
${type ? `<metadataMatches><metadataDescriptor>recordType.meta.hikvision.com/${type}</metadataDescriptor></metadataMatches>` : ''}
</searchMatchItem>`).join('')}</matchList>` : ''}
</CMSearchResult>`;

test('clock times round-trip and refuse impossible dates', () => {
  const s = parseClock('2026-12-21T10:15:30');
  assert.equal(formatClock(s), '2026-12-21T10:15:30');
  assert.equal(compactClock(s), '20261221T101530');
  assert.equal(parseClock('2026-12-22T00:00:00') - parseClock('2026-12-21T00:00:00'), 86400);
  for (const bad of ['2026-02-30T00:00:00', '2026-12-21T24:00:00', '2026-12-21 10:15:30', '1999-01-01T00:00:00', '', null, 5]) {
    assert.equal(parseClock(bad), null, String(bad));
  }
});

test('recorder times keep their clock fields whatever zone suffix they carry', () => {
  const want = parseClock('2026-12-21T10:15:00');
  assert.equal(parseDeviceStamp('2026-12-21T10:15:00Z'), want);
  assert.equal(parseDeviceStamp('2026-12-21T10:15:00+05:30'), want);
  assert.equal(parseDeviceStamp('2026-12-21T10:15:00.000Z'), want);
  assert.equal(parseDeviceStamp('yesterday'), null);
});

test('the search body names the track, the day and the page', () => {
  const xml = buildRecordSearchXml({
    searchId: 'ABC', trackIds: ['501'], from: at('2026-12-21T00:00:00'), to: at('2026-12-21T23:59:59'), position: 50, maxResults: 50,
  });
  assert.match(xml, /<trackList><trackID>501<\/trackID><\/trackList>/);
  assert.match(xml, /<startTime>2026-12-21T00:00:00Z<\/startTime><endTime>2026-12-21T23:59:59Z<\/endTime>/);
  assert.match(xml, /<searchResultPostion>50<\/searchResultPostion>/);
  assert.match(xml, /recordType\.meta\.std-cgi\.com/);
  assert.doesNotMatch(buildRecordSearchXml({ searchId: 'A', trackIds: ['101'], from: 0, to: 1, position: 0, maxResults: 1, withTypes: false }), /metadataList/);
  assert.match(buildRecordSearchXml({ searchId: '<x>', trackIds: ['1&1'], from: 0, to: 1, position: 0, maxResults: 1 }), /&#60;x&#62;.*1&#38;1/);
});

test('a result page gives spans with their record type, and says when more follow', () => {
  const page = parseRecordSearch(resultXml({
    status: 'MORE',
    items: [
      ['2026-12-21T00:00:00Z', '2026-12-21T01:00:00Z', 'timing'],
      ['2026-12-21T01:10:00Z', '2026-12-21T01:12:00Z', 'motion'],
      ['2026-12-21T02:00:00Z', '2026-12-21T01:00:00Z', 'timing'], // end before start: dropped
    ],
  }));
  assert.equal(page.status, 'MORE');
  assert.equal(page.count, 3);
  assert.deepEqual(page.matches.map((m) => [formatClock(m.start), m.type, m.trackId]), [
    ['2026-12-21T00:00:00', 'continuous', '501'], ['2026-12-21T01:10:00', 'motion', '501'],
  ]);
  assert.equal(parseRecordSearch(resultXml({ status: 'NO MATCHES' })).status, 'NO MATCHES');
  assert.equal(parseRecordSearch('<html>nope</html>').status, 'FAILED');
});

test('record types are put in plain groups', () => {
  assert.equal(recordTypeOf('recordType.meta.hikvision.com/timing'), 'continuous');
  assert.equal(recordTypeOf('recordType.meta.hikvision.com/VMD'), 'motion');
  assert.equal(recordTypeOf('recordType.meta.hikvision.com/AlarmInput'), 'alarm');
  assert.equal(recordTypeOf('recordType.meta.hikvision.com/manual'), 'manual');
  assert.equal(recordTypeOf('recordType.meta.hikvision.com/lineDetection'), 'event');
  assert.equal(recordTypeOf('recordType.meta.hikvision.com/somethingNew'), 'other');
  assert.equal(recordTypeOf(undefined), 'continuous');
});

test('spans are clipped to the day and touching spans of one type are joined', () => {
  const from = at('2026-12-21T00:00:00');
  const to = at('2026-12-21T23:59:59');
  const spans = [
    { start: at('2026-12-21T01:00:01'), end: at('2026-12-21T02:00:00'), type: 'continuous' },
    { start: at('2026-12-20T23:00:00'), end: at('2026-12-21T01:00:00'), type: 'continuous' },
    { start: at('2026-12-21T01:30:00'), end: at('2026-12-21T01:31:00'), type: 'motion' },
    { start: at('2026-12-21T23:00:00'), end: at('2026-12-22T01:00:00'), type: 'continuous' },
  ];
  assert.deepEqual(mergeSpans(spans, from, to).map((s) => [formatClock(s.start), formatClock(s.end), s.type]), [
    ['2026-12-21T00:00:00', '2026-12-21T02:00:00', 'continuous'],
    ['2026-12-21T01:30:00', '2026-12-21T01:31:00', 'motion'],
    ['2026-12-21T23:00:00', '2026-12-21T23:59:59', 'continuous'],
  ]);
});

/** A client whose postXml answers pages in turn and records the bodies. */
const pagedClient = (pages) => {
  const bodies = [];
  return {
    bodies,
    postXml: async (path, xml) => {
      bodies.push(xml);
      const next = pages.shift();
      if (next instanceof Error) throw next;
      return { status: 200, body: Buffer.from(next) };
    },
  };
};

test('the search reads every page of a camera, one camera after the other', async () => {
  const client = pagedClient([
    resultXml({ status: 'MORE', items: [['2026-12-21T00:00:00Z', '2026-12-21T01:00:00Z', 'timing']] }),
    resultXml({ status: 'OK', items: [['2026-12-21T01:00:00Z', '2026-12-21T02:00:00Z', 'timing']] }),
    resultXml({ status: 'NO MATCHES' }),
  ]);
  const found = await searchRecordings(client, { cameraNos: [5, 6], from: at('2026-12-21T00:00:00'), to: at('2026-12-21T23:59:59') });
  assert.equal(found.length, 2);
  assert.deepEqual(found[0].segments.map((s) => [formatClock(s.start), formatClock(s.end)]), [['2026-12-21T00:00:00', '2026-12-21T02:00:00']]);
  assert.deepEqual(found[1].segments, []);
  assert.match(client.bodies[1], /<searchResultPostion>1</);
  assert.match(client.bodies[2], /<trackID>601</);
  assert.equal(client.bodies[0].match(/<searchID>(.*?)</)[1], client.bodies[1].match(/<searchID>(.*?)</)[1], 'pages share one search id');
});

test('a recorder that refuses the record-type filter is searched without it', async () => {
  const client = pagedClient([
    new IsapiError('HTTP_ERROR', 'bad xml', 400),
    resultXml({ items: [['2026-12-21T00:00:00Z', '2026-12-21T01:00:00Z']] }),
  ]);
  const [cam] = await searchRecordings(client, { cameraNos: [1], from: at('2026-12-21T00:00:00'), to: at('2026-12-21T23:59:59') });
  assert.equal(cam.segments.length, 1);
  assert.doesNotMatch(client.bodies[1], /metadataList/);
});

test('search errors and a client without POST are reported, not hidden', async () => {
  const day = { cameraNos: [1], from: at('2026-12-21T00:00:00'), to: at('2026-12-21T23:59:59') };
  await assert.rejects(searchRecordings(pagedClient([new IsapiError('TIMEOUT')]), day), (e) => e.code === 'TIMEOUT');
  await assert.rejects(searchRecordings(pagedClient(['<x/>']), day), (e) => e.code === 'BAD_RESPONSE');
  await assert.rejects(searchRecordings({}, day), (e) => e.code === 'NOT_FOUND');
});

test('RTSP playback of a directly reached recorder names the track and the times', () => {
  assert.equal(trackIdOf(12), '1201');
  assert.equal(playbackRtspPath(5, at('2026-12-21T10:15:00'), at('2026-12-21T13:15:00')),
    '/Streaming/tracks/501/?starttime=20261221T101500Z&endtime=20261221T131500Z');
});

test('clockSecondsAt: a moment as the wall time in a time zone, read as clock seconds', () => {
  const ms = Date.parse('2026-12-22T12:00:00Z');
  assert.equal(formatClock(clockSecondsAt(ms, 'Asia/Kolkata')), '2026-12-22T17:30:00');
  assert.equal(formatClock(clockSecondsAt(ms, 'UTC')), '2026-12-22T12:00:00');
  assert.equal(formatClock(clockSecondsAt(ms, 'America/New_York')), '2026-12-22T07:00:00');
  const local = new Date(ms);
  const here = Date.UTC(local.getFullYear(), local.getMonth(), local.getDate(), local.getHours(), local.getMinutes()) / 1000;
  assert.equal(clockSecondsAt(ms, 'Not/AZone'), here, 'an unknown zone: this server\'s clock');
  assert.equal(clockSecondsAt(ms), here, 'no zone: this server\'s clock');
});
