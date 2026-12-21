import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createReachabilityLog, formatDuration, logRemoteSession } from '../src/reachability.js';
import { createCameraTally } from '../src/camera-tally.js';
import { plainAddress } from '../src/cpplus/autoconnect.js';

const captureLogger = () => {
  const lines = [];
  return { lines, info: (m) => lines.push(['INFO', m]), warn: (m) => lines.push(['WARN', m]), error: (m) => lines.push(['ERROR', m]) };
};
const MIN = 60_000;
const SHOP = Object.freeze({ id: '0a1b2c3d', name: 'Shop front', host: '10.0.0.5' });

test('formatDuration gives short human durations', () => {
  assert.equal(formatDuration(35_000), '35 s');
  assert.equal(formatDuration(4 * MIN + 10_000), '4 min');
  assert.equal(formatDuration(9 * 60 * MIN + 12 * MIN), '9 h 12 min');
  assert.equal(formatDuration(3 * 60 * MIN), '3 h');
  assert.equal(formatDuration(51 * 60 * MIN), '2 d 3 h');
  assert.equal(formatDuration(-5), '0 s');
});

test('reachability logs only transitions, in plain words', () => {
  const logger = captureLogger();
  let clock = 0;
  const log = createReachabilityLog({ logger, now: () => clock });

  log.record(SHOP, true); // first sight, answering: nothing to say
  log.record(SHOP, true);
  assert.equal(logger.lines.length, 0);

  clock = 10 * MIN;
  log.record(SHOP, false);
  log.record(SHOP, false);
  log.record(SHOP, false);
  clock = 14 * MIN;
  log.record(SHOP, true);
  log.record(SHOP, true);

  assert.deepEqual(logger.lines, [
    ['WARN', 'Recorder "Shop front" stopped answering.'],
    ['INFO', 'Recorder "Shop front" is answering again (was down 4 min).'],
  ]);
});

test('reachability logs a recorder that is down when first seen, once', () => {
  const logger = captureLogger();
  const log = createReachabilityLog({ logger, now: () => 0 });
  log.record({ id: 'aaaaaaaa', host: '10.0.0.9' }, false);
  log.record({ id: 'aaaaaaaa', host: '10.0.0.9' }, false);
  assert.deepEqual(logger.lines, [['WARN', 'Recorder "10.0.0.9" is not answering.']]);

  log.forget('aaaaaaaa');
  log.record({ id: 'aaaaaaaa', host: '10.0.0.9' }, true);
  assert.equal(logger.lines.length, 1, 'a forgotten recorder starts fresh');
});

test('remote recorder sessions log connect (with address) and disconnect (with uptime)', () => {
  const logger = captureLogger();
  let clock = 0;
  const session = new EventEmitter();
  logRemoteSession(session, { name: 'CP Plus NVR (remote)' }, plainAddress('::ffff:106.219.85.206'), { logger, now: () => clock });
  clock = (9 * 60 + 12) * MIN;
  session.emit('close');
  assert.deepEqual(logger.lines, [
    ['INFO', 'Recorder "CP Plus NVR (remote)" connected from 106.219.85.206.'],
    ['WARN', 'Recorder "CP Plus NVR (remote)" disconnected (was connected 9 h 12 min).'],
  ]);
  assert.equal(plainAddress(undefined), 'an unknown address');
});

test('camera tally sums known camera lists and forgets removed recorders', () => {
  const tally = createCameraTally();
  assert.equal(tally.summary(), null, 'unknown until a camera list was fetched');
  tally.record('aaaaaaaa', [{ online: true }, { online: false }, { online: null }]);
  tally.record('bbbbbbbb', [{ online: true }]);
  assert.deepEqual(tally.summary(), { total: 4, online: 2 });
  tally.record('aaaaaaaa', [{ online: true }]);
  assert.deepEqual(tally.summary(), { total: 2, online: 2 }, 'latest list replaces the old one');
  tally.forget('bbbbbbbb');
  assert.deepEqual(tally.summary(), { total: 1, online: 1 });
});
