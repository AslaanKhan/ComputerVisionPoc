import test from 'node:test';
import assert from 'node:assert/strict';
import { ipInList, parseIp } from '../src/policy/cidr.js';
import { scheduleState } from '../src/policy/schedule.js';
import { can } from '../src/policy/can.js';
import { ORG, REF, NOW, MIN, DAY, ctx, grant, snapshot, user } from './helpers/policy-fixture.js';

const HOUR = 60 * MIN;
const outcome = (d) => (d.allow ? 'ALLOW' : d.code);

test('cidr: parses IPv4, IPv6 and IPv4-mapped addresses; refuses junk', () => {
  assert.deepEqual(parseIp('203.0.113.7'), { v: 4, n: 0xcb007107n });
  assert.deepEqual(parseIp('::ffff:203.0.113.7'), { v: 4, n: 0xcb007107n });
  assert.deepEqual(parseIp('::FFFF:cb00:7107'), { v: 4, n: 0xcb007107n });
  assert.deepEqual(parseIp('::1'), { v: 6, n: 1n });
  assert.deepEqual(parseIp('2001:db8::'), { v: 6, n: 0x20010db8n << 96n });
  assert.equal(parseIp('2001:db8:0:0:0:0:0:1').n, (0x20010db8n << 96n) | 1n);
  const junk = ['', '1.2.3', '1.2.3.4.5', '256.1.1.1', '01.2.3.4', '1.2.3.-1', 'a.b.c.d', ':::', '1::2::3',
    '1:2:3:4:5:6:7:8:9', '1:2:3:4:5:6:7', 'fe80::1%eth0', '12345::', 'g::1', '::1.2.3', '1:2:3:4:5:6:7::8', null, 7];
  for (const s of junk) assert.equal(parseIp(s), null, String(s));
});

test('cidr: IPv4 and IPv6 ranges (table)', () => {
  const cases = [
    ['203.0.113.7', ['203.0.113.0/24'], true],
    ['203.0.114.7', ['203.0.113.0/24'], false],
    ['10.1.2.3', ['10.0.0.0/8', '192.168.0.0/16'], true],
    ['192.168.9.9', ['10.0.0.0/8', '192.168.0.0/16'], true],
    ['8.8.8.8', ['0.0.0.0/0'], true],
    ['203.0.113.7', ['203.0.113.7'], true],
    ['203.0.113.8', ['203.0.113.7/32'], false],
    ['::ffff:203.0.113.7', ['203.0.113.0/24'], true],
    ['203.0.113.7', ['::ffff:203.0.113.0/120'], true],
    ['2001:db8:1::5', ['2001:db8::/32'], true],
    ['2001:db9::5', ['2001:db8::/32'], false],
    ['2001:db8::1', ['2001:db8::1/128'], true],
    ['2001:db8::2', ['2001:db8::1/128'], false],
    ['::1', ['::/0'], true],
    ['203.0.113.7', ['::/0'], false],
    ['2001:db8::1', ['0.0.0.0/0'], false],
    ['203.0.113.7', ['203.0.113.0/33', 'nonsense', '1.2.3.4/x', '/24', '1.2.3.4/-1', '1.2.3.4/08'], false],
    ['2001:db8::1', ['2001:db8::/129'], false],
    ['garbage', ['0.0.0.0/0'], false],
    [undefined, ['0.0.0.0/0'], false],
    ['203.0.113.7', [], false],
  ];
  for (const [ip, list, want] of cases) assert.equal(ipInList(ip, list), want, `${ip} in ${list}`);
});

// 2026-12-22 is a Tuesday (ISO day 2). In Asia/Kolkata (UTC+5:30), 22:00 local is 16:30 UTC.
const IST = (day, hh, mm) => Date.UTC(2026, 11, day, hh, mm) - 330 * MIN;
const night = { tz: 'Asia/Kolkata', windows: [{ days: [1, 2, 3, 4, 5], from: '22:00', to: '06:00' }] };

test('schedule: a window over midnight in a time zone (the day is the start day)', () => {
  const cases = [
    ['Tue 21:59', IST(22, 21, 59), false, null],
    ['Tue 22:00', IST(22, 22, 0), true, IST(23, 6, 0)],
    ['Tue 23:30', IST(22, 23, 30), true, IST(23, 6, 0)],
    ['Wed 05:59 (started Tue)', IST(23, 5, 59), true, IST(23, 6, 0)],
    ['Wed 06:00', IST(23, 6, 0), false, null],
    ['Sat 02:00 (started Fri)', IST(26, 2, 0), true, IST(26, 6, 0)],
    ['Sat 23:00 (Sat not listed)', IST(26, 23, 0), false, null],
    ['Mon 03:00 (Sun not listed)', IST(28, 3, 0), false, null],
    ['Mon 22:30', IST(28, 22, 30), true, IST(29, 6, 0)],
  ];
  for (const [name, now, active, until] of cases) {
    assert.deepEqual(scheduleState(night, now), active ? { active, until } : { active }, name);
  }
});

test('schedule: same-day windows, 24:00, several windows, other zones', () => {
  const day = { tz: 'Asia/Kolkata', windows: [{ days: [2], from: '09:00', to: '17:30' }] };
  assert.deepEqual(scheduleState(day, IST(22, 9, 0)), { active: true, until: IST(22, 17, 30) });
  assert.deepEqual(scheduleState(day, IST(22, 17, 30)), { active: false });
  assert.deepEqual(scheduleState(day, IST(29, 8, 59)), { active: false });
  const late = { tz: 'Asia/Kolkata', windows: [{ days: [7], from: '20:00', to: '24:00' }] };
  assert.deepEqual(scheduleState(late, IST(27, 23, 59)), { active: true, until: IST(28, 0, 0) });
  const two = { tz: 'Asia/Kolkata', windows: [{ days: [2], from: '08:00', to: '10:00' },
    { days: [2], from: '09:00', to: '12:00' }] };
  assert.deepEqual(scheduleState(two, IST(22, 9, 30)), { active: true, until: IST(22, 12, 0) });
  const utc = { tz: 'UTC', windows: [{ days: [2], from: '06:00', to: '07:00' }] };
  assert.deepEqual(scheduleState(utc, NOW), { active: true, until: Date.UTC(2026, 11, 22, 7, 0) });
  const ny = { tz: 'America/New_York', windows: [{ days: [2], from: '01:00', to: '02:00' }] };
  assert.equal(scheduleState(ny, Date.UTC(2026, 11, 22, 6, 30)).active, true); // 01:30 EST
});

test('schedule: anything unreadable never matches (fails closed)', () => {
  const bad = [
    null, {}, { tz: 'Asia/Kolkata' }, { tz: 'Mars/Olympus', windows: [{ days: [2], from: '00:00', to: '24:00' }] },
    { tz: 'Asia/Kolkata', windows: [] },
    { tz: 'Asia/Kolkata', windows: [{ days: [2], from: '10:00', to: '10:00' }] },
    { tz: 'Asia/Kolkata', windows: [{ days: [2], from: '24:00', to: '10:00' }] },
    { tz: 'Asia/Kolkata', windows: [{ days: [2], from: '9:00', to: '23:00' }] },
    { tz: 'Asia/Kolkata', windows: [{ days: [0, 8], from: '00:00', to: '24:00' }] },
    { tz: 'Asia/Kolkata', windows: [{ days: 'all', from: '00:00', to: '24:00' }] },
    { tz: 'Asia/Kolkata', windows: [null] },
  ];
  for (const s of bad) assert.deepEqual(scheduleState(s, NOW), { active: false }, JSON.stringify(s));
});

test('can: grant validity, schedules and IP lists (table)', () => {
  const cam = { type: 'camera', id: 'cam-1-1' };
  const rec = { type: 'recorder', id: 'rec-1' };
  const cases = [
    ['inside the validity', { validFrom: NOW - DAY, validUntil: NOW + DAY }, 'ALLOW'],
    ['open-ended validity', { validFrom: new Date(NOW - DAY).toISOString(), validUntil: null }, 'ALLOW'],
    ['not started yet', { validFrom: NOW + MIN }, 'OUTSIDE_VALIDITY'],
    ['ended exactly now', { validUntil: NOW }, 'OUTSIDE_VALIDITY'],
    ['an unreadable end', { validUntil: 'tomorrow' }, 'OUTSIDE_VALIDITY'],
    ['inside the schedule', { schedule: { tz: 'Asia/Kolkata', windows: [{ days: [2], from: '11:00', to: '13:00' }] } },
      'ALLOW'],
    ['outside the schedule', { schedule: night }, 'OUTSIDE_SCHEDULE'],
    ['from an allowed network', { ipAllow: ['203.0.113.0/24'] }, 'ALLOW'],
    ['from elsewhere', { ipAllow: ['198.51.100.0/24'] }, 'IP_NOT_ALLOWED'],
    ['an empty IP list allows nowhere', { ipAllow: [] }, 'IP_NOT_ALLOWED'],
  ];
  for (const [name, extra, want] of cases) {
    const snap = snapshot({ userId: 'u-g', grants: [grant('user', 'u-g', cam, 'guard', extra)] });
    assert.equal(outcome(can(user('u-g'), 'live.view', REF.cam11, ctx(), snap)), want, name);
  }
  // A sleeping grant tells its own holder why (decision 2026-12-22); a stranger still learns nothing.
  const asleep = snapshot({ userId: 'u-g', grants: [grant('user', 'u-g', cam, 'guard', { schedule: night })] });
  assert.equal(can(user('u-g'), 'live.view', REF.cam11, ctx(), asleep).status, 403);
  assert.equal(outcome(can(user('u-stranger'), 'live.view', REF.cam11, ctx(), asleep)), 'NOT_FOUND');
  assert.equal(outcome(can(user('u-g'), 'live.view', REF.cam21, ctx(), asleep)), 'NOT_FOUND', 'not where the grant is');
  assert.equal(outcome(can(user('u-g'), 'settings.write', REF.cam11, ctx(), asleep)), 'NOT_FOUND',
    'only sleeping grants, none with the permission: nothing (decision 2026-12-22)');
  // When another right is active here, the sleeping grant's reason is given instead of a bare denial.
  const reasons = [
    [{ validFrom: NOW + MIN }, 'OUTSIDE_VALIDITY'],
    [{ schedule: night }, 'OUTSIDE_SCHEDULE'],
    [{ ipAllow: ['198.51.100.0/24'] }, 'IP_NOT_ALLOWED'],
  ];
  for (const [extra, code] of reasons) {
    const grants = [grant('user', 'u-g', rec, 'live_only'), grant('user', 'u-g', cam, 'guard', extra)];
    const d = can(user('u-g'), 'ptz.control', REF.cam11, ctx(), snapshot({ userId: 'u-g', grants }));
    assert.deepEqual({ code: d.code, status: d.status }, { code, status: 403 }, code);
  }
});

test('can: several sleeping grants: the reason closest to working now wins (IP, then schedule, then validity)', () => {
  const cam = { type: 'camera', id: 'cam-1-1' };
  const rec = { type: 'recorder', id: 'rec-1' };
  const ip = { ipAllow: ['198.51.100.0/24'] };
  const sched = { schedule: night };
  const valid = { validFrom: NOW + DAY };
  const cases = [
    [[valid, sched, ip], 'IP_NOT_ALLOWED'],
    [[ip, valid, sched], 'IP_NOT_ALLOWED'],
    [[valid, sched], 'OUTSIDE_SCHEDULE'],
    [[sched, valid], 'OUTSIDE_SCHEDULE'],
    [[valid, { validUntil: NOW - DAY }], 'OUTSIDE_VALIDITY'],
  ];
  for (const [extras, want] of cases) {
    const grants = extras.map((extra, i) => grant('user', 'u-g', i % 2 ? rec : cam, 'guard', extra));
    assert.equal(can(user('u-g'), 'live.view', REF.cam11, ctx(), snapshot({ userId: 'u-g', grants })).code, want,
      JSON.stringify(extras));
  }
  // Only sleeping grants that hold the permission give a reason.
  const grants = [grant('user', 'u-g', cam, 'live_only', ip), grant('user', 'u-g', rec, 'guard', sched)];
  assert.equal(can(user('u-g'), 'ptz.control', REF.cam11, ctx(), snapshot({ userId: 'u-g', grants })).code,
    'OUTSIDE_SCHEDULE');
});

test('can: IPv6 clients against a grant IP list', () => {
  const grants = [grant('user', 'u-g', { type: 'org', id: ORG.id }, 'viewer', { ipAllow: ['2001:db8::/48'] })];
  const snap = snapshot({ userId: 'u-g', grants });
  assert.equal(outcome(can(user('u-g'), 'live.view', REF.cam21, ctx({ ip: '2001:db8:0:1::9' }), snap)), 'ALLOW');
  assert.equal(outcome(can(user('u-g'), 'live.view', REF.cam21, ctx({ ip: '2001:db8:1::9' }), snap)), 'IP_NOT_ALLOWED');
  assert.equal(outcome(can(user('u-g'), 'live.view', REF.cam21, ctx({ ip: undefined }), snap)), 'IP_NOT_ALLOWED');
});

test('can: the org IP allow list applies to members too', () => {
  const security = { ipAllowlist: ['10.0.0.0/8', '2001:db8::/32'] };
  const snap = snapshot({ userId: 'u-own', role: 'owner', org: { security } });
  assert.equal(outcome(can(user('u-own'), 'live.view', REF.cam11, ctx({ ip: '10.9.8.7' }), snap)), 'ALLOW');
  assert.equal(outcome(can(user('u-own'), 'live.view', REF.cam11, ctx({ ip: '::ffff:10.9.8.7' }), snap)), 'ALLOW');
  assert.equal(outcome(can(user('u-own'), 'live.view', REF.cam11, ctx(), snap)), 'IP_NOT_ALLOWED');
  const none = snapshot({ userId: 'u-own', role: 'owner', org: { security: { ipAllowlist: null } } });
  assert.equal(outcome(can(user('u-own'), 'live.view', REF.cam11, ctx(), none)), 'ALLOW');
});

test('can: playbackMaxDays has union semantics, capped by the plan', () => {
  const rec = { type: 'recorder', id: 'rec-1' };
  const cam = { type: 'camera', id: 'cam-1-1' };
  const playbackFrom = (grants, snapInput = {}) =>
    can(user('u-g'), 'playback.view', REF.cam11, ctx(), snapshot({ userId: 'u-g', grants, ...snapInput }))
      .obligations.playbackFrom;
  assert.equal(playbackFrom([grant('user', 'u-g', cam, 'guard', { playbackMaxDays: 1 })]), NOW - DAY);
  assert.equal(playbackFrom([grant('user', 'u-g', cam, 'guard', { playbackMaxDays: 1 }),
    grant('user', 'u-g', rec, 'viewer', { playbackMaxDays: 7 })]), NOW - 7 * DAY, 'the most generous wins');
  assert.equal(playbackFrom([grant('user', 'u-g', cam, 'guard', { playbackMaxDays: 1 }),
    grant('user', 'u-g', rec, 'viewer')]), NOW - 90 * DAY, 'a grant without a cap: the plan limit');
  assert.equal(playbackFrom([grant('user', 'u-g', cam, 'guard', { playbackMaxDays: 365 })]), NOW - 90 * DAY,
    'the plan caps a grant');
  assert.equal(playbackFrom([grant('user', 'u-g', cam, 'guard', { playbackMaxDays: 1 }),
    grant('user', 'u-g', rec, 'viewer', { playbackMaxDays: 30, validFrom: NOW + DAY })]), NOW - DAY,
  'a sleeping grant does not count');
  assert.equal(playbackFrom([grant('user', 'u-g', cam, 'guard', { playbackMaxDays: 5 }),
    grant('user', 'u-g', rec, 'live_only', { playbackMaxDays: 60 })]), NOW - 5 * DAY,
  'only grants holding the permission count');
  assert.equal(playbackFrom([grant('user', 'u-g', cam, 'guard')], { org: { kind: 'platform', planKey: 'internal' } }),
    null, 'unlimited');
});

test('can: the until obligation is when the last active right lapses', () => {
  const cam = { type: 'camera', id: 'cam-1-1' };
  const rec = { type: 'recorder', id: 'rec-1' };
  const until = (grants, snapInput = {}) =>
    can(user('u-g'), 'live.view', REF.cam11, ctx(), snapshot({ userId: 'u-g', grants, ...snapInput })).obligations.until;
  const lunch = { tz: 'Asia/Kolkata', windows: [{ days: [2], from: '11:00', to: '13:00' }] };
  assert.equal(until([grant('user', 'u-g', cam, 'guard', { validUntil: NOW + HOUR })]), NOW + HOUR);
  assert.equal(until([grant('user', 'u-g', cam, 'guard', { schedule: lunch })]), IST(22, 13, 0));
  assert.equal(until([grant('user', 'u-g', cam, 'guard', { schedule: lunch, validUntil: NOW + 10 * MIN })]),
    NOW + 10 * MIN, 'a grant lapses at the earlier of its ends');
  assert.equal(until([grant('user', 'u-g', cam, 'guard', { validUntil: NOW + HOUR }),
    grant('user', 'u-g', rec, 'viewer', { validUntil: NOW + 2 * HOUR })]), NOW + 2 * HOUR, 'union: the later one');
  assert.equal(until([grant('user', 'u-g', cam, 'guard', { validUntil: NOW + HOUR })], { role: 'viewer' }), null,
    'membership never lapses on its own');
});
