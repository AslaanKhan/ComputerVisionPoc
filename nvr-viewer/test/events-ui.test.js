// The events list in the Recordings section (public/js/recordings/events.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installFakeDom } from './helpers/fake-dom.js';
import { createEventsPanel, durationText, eventRow, eventsQuery } from '../public/js/recordings/events.js';
import { parseClock } from '../public/js/recordings/clock.js';

const MOTION = Object.freeze({ time: '2026-12-21T10:15:00', end: '2026-12-21T10:16:05', category: 'motion', label: 'Motion', cameraNo: 3, detail: '', source: 'log' });
const TEMP = Object.freeze({ time: '2026-12-21T11:37:53', end: null, category: 'temperature', label: 'Over Temperature', cameraNo: null, detail: 'Location: CPU', source: 'log' });

test('event lengths and the day query read plainly', () => {
  assert.equal(durationText(5), '5 s');
  assert.equal(durationText(65), '1 min 5 s');
  assert.equal(durationText(120), '2 min');
  assert.equal(durationText(3720), '1 h 2 min');
  assert.equal(eventsQuery({ date: '2026-12-21', type: 'motion', cameraNo: 4 }),
    'from=2026-12-21T00%3A00%3A00&to=2026-12-21T23%3A59%3A59&type=motion&camera=4');
  assert.equal(eventsQuery({ date: '2026-12-21', type: '', cameraNo: null }), 'from=2026-12-21T00%3A00%3A00&to=2026-12-21T23%3A59%3A59&type=all');
  assert.equal(eventsQuery({ date: 'nope', type: 'all', cameraNo: null }), null);
});

test('a camera event of a recorder that plays recordings is a button that jumps there', () => {
  const restore = installFakeDom();
  try {
    const jumps = [];
    const row = eventRow(MOTION, { playable: true, cameraName: (n) => `Gate ${n}`, onJump: (c, s) => jumps.push([c, s]) });
    const button = row.querySelector('button');
    assert.ok(button);
    assert.equal(row.querySelector('.rec-ev-time').textContent, '10:15:00–10:16:05 (1 min 5 s)');
    assert.equal(row.querySelector('.rec-ev-camera').textContent, 'Gate 3');
    button.click();
    assert.deepEqual(jumps, [[3, parseClock('2026-12-21T10:15:00')]]);
    assert.equal(eventRow(MOTION, { playable: false, cameraName: String, onJump() {} }).querySelector('button'), null, 'CP Plus: no recordings yet');
    assert.equal(eventRow(TEMP, { playable: true, cameraName: String, onJump() {} }).querySelector('button'), null, 'no camera, nothing to play');
  } finally {
    restore();
  }
});

test('the panel asks for the chosen day, kind and camera, and lists what came back', async () => {
  const restore = installFakeDom();
  try {
    const asked = [];
    const request = async (method, url) => { asked.push(url); return { playback: false, truncated: true, notes: ['note'], events: [MOTION, TEMP] }; };
    const panel = createEventsPanel({
      getContext: () => ({ nvrId: 'c0ffee01', date: '2026-12-21', cameraNo: 3, cameras: [{ cameraNo: 3, name: 'Gate' }] }),
      onJump() {}, request,
    });
    await panel.load();
    assert.equal(asked[0], 'api/nvrs/c0ffee01/events?from=2026-12-21T00%3A00%3A00&to=2026-12-21T23%3A59%3A59&type=all&camera=3');
    assert.equal(panel.element.querySelectorAll('li').length, 2);
    const status = panel.element.querySelector('.rec-ev-status').textContent;
    assert.match(status, /2 events\./);
    assert.match(status, /more than this app reads/);
    assert.match(status, /note/);
  } finally {
    restore();
  }
});

test('the panel shows the server\'s reason when the log cannot be read', async () => {
  const restore = installFakeDom();
  try {
    const panel = createEventsPanel({
      getContext: () => ({ nvrId: 'c0ffee01', date: '2026-12-21', cameraNo: null, cameras: [] }),
      onJump() {}, request: async () => { throw new Error("Events for this recorder aren't available yet."); },
    });
    await panel.load();
    assert.equal(panel.element.querySelector('.rec-ev-status').textContent, "Events for this recorder aren't available yet.");
  } finally {
    restore();
  }
});
