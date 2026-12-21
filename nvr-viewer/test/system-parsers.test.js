import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseDeviceTime, parseStorage } from '../src/isapi/system-parsers.js';
import { STORAGE_XML, TIME_XML } from './helpers/fixtures.js';

test('parseStorage lists recording disks with sizes in bytes and health', () => {
  const disks = parseStorage(STORAGE_XML);
  assert.equal(disks.length, 2);
  assert.deepEqual({ ...disks[0] }, {
    id: '1', name: 'hdd1', type: 'SATA', status: 'ok', healthy: true,
    capacityBytes: 3815447 * 1024 * 1024, freeBytes: 412160 * 1024 * 1024, property: 'RW',
  });
  assert.equal(disks[1].healthy, false);
  assert.equal(disks[1].status, 'unformatted');
});

test('parseStorage handles one disk, no disks and other documents', () => {
  const one = '<storage><hddList><hdd><id>1</id><status>OK</status><capacity>100</capacity></hdd></hddList></storage>';
  assert.equal(parseStorage(one).length, 1);
  assert.equal(parseStorage(one)[0].healthy, true, 'status is case-insensitive');
  assert.equal(parseStorage(one)[0].freeBytes, null);
  assert.deepEqual(parseStorage('<storage><hddList/></storage>'), []);
  assert.throws(() => parseStorage('<ResponseStatus/>'));
});

test('parseDeviceTime reads the NVR clock and how it is set', () => {
  const time = parseDeviceTime(TIME_XML);
  assert.equal(time.mode, 'NTP');
  assert.equal(time.localTime, '2026-12-18T18:20:05+05:30');
  assert.equal(time.epochMs, Date.parse('2026-12-18T12:50:05Z'));
  assert.equal(time.timeZone, 'CST-5:30:00');
  assert.throws(() => parseDeviceTime('<DeviceInfo/>'));
});

test('parseDeviceTime tolerates clocks without an offset', () => {
  const time = parseDeviceTime('<Time><timeMode>manual</timeMode><localTime>garbage</localTime></Time>');
  assert.equal(time.epochMs, null);
});
