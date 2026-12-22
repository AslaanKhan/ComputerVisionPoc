// Events and bookmarks as marks on the Recordings day bar (public/js/recordings/{marks,event-marks,day-marks}.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installFakeDom } from './helpers/fake-dom.js';
import {
  bookmarkMarkText, createMarks, eventMarkText, layoutEventMarks, MERGE_PCT,
} from '../public/js/recordings/marks.js';
import { createEventMarkSource, filterEvents, MARK_FILTERS } from '../public/js/recordings/event-marks.js';
import { createDayMarks, marksSummary } from '../public/js/recordings/day-marks.js';
import { dayStart, parseClock } from '../public/js/recordings/clock.js';

const DAY = '2026-12-21';
const START = dayStart(DAY);
const at = (hms) => parseClock(`${DAY}T${hms}`);
const flush = () => new Promise((r) => setImmediate(r));
const settle = async () => { for (let i = 0; i < 10; i += 1) await flush(); };
const EVENTS = Object.freeze([
  { time: `${DAY}T10:00:00`, end: null, category: 'motion', label: 'Motion' },
  { time: `${DAY}T10:01:00`, end: `${DAY}T10:02:00`, category: 'motion', label: 'Motion' },
  { time: `${DAY}T10:00:30`, end: null, category: 'smart', label: 'Line crossing' },
  { time: `${DAY}T13:00:00`, end: null, category: 'disk', label: 'Disk full' },
  { time: `${DAY}T14:00:00`, end: null, category: 'login', label: 'Login' },
  { time: 'not a time', end: null, category: 'motion', label: '' },
]);

test('the filter keeps the kinds it names, as clock seconds, and drops bad times', () => {
  // Arrange / Act
  const all = filterEvents(EVENTS, 'all');
  // Assert
  assert.deepEqual(all.map((e) => e.category), ['motion', 'motion', 'smart', 'disk'], 'logins are not marked');
  assert.equal(all[1].end, at('10:02:00'));
  assert.deepEqual(filterEvents(EVENTS, 'alarm').map((e) => e.label), ['Line crossing']);
  assert.deepEqual(filterEvents(EVENTS, 'recorder').map((e) => e.category), ['disk']);
  assert.deepEqual(filterEvents(EVENTS, 'none'), []);
  assert.deepEqual(filterEvents(EVENTS, 'nonsense'), []);
  assert.ok(MARK_FILTERS.every((f) => f.label && Object.isFrozen(f)));
});

test('nearby events of one kind become one mark; other kinds and far events stay apart', () => {
  const marks = layoutEventMarks(filterEvents(EVENTS, 'all'), START);
  assert.deepEqual(marks.map((m) => [m.category, m.count]), [['motion', 2], ['smart', 1], ['disk', 1]]);
  const motion = marks[0];
  assert.equal(motion.end, at('10:02:00'));
  assert.ok(Math.abs(motion.left - (10 / 24) * 100) < 1e-9);
  assert.ok(motion.width > 0.1 && motion.width <= MERGE_PCT + 0.2);
  assert.ok(marks.every((m) => m.width >= 0.3), 'every mark can be clicked');
  // Events outside the day are left out; one that started the day before is cut at 00:00.
  const edge = layoutEventMarks([
    { start: START - 60, end: START + 60, category: 'alarm', label: '' },
    { start: START + 86_400, end: null, category: 'alarm', label: '' },
    { start: START - 600, end: START - 300, category: 'alarm', label: '' },
  ], START);
  assert.equal(edge.length, 1);
  assert.equal(edge[0].start, START);
  assert.equal(edge[0].left, 0);
});

test('marks read plainly', () => {
  assert.equal(eventMarkText({ category: 'motion', start: at('10:00:00'), end: at('10:02:00'), count: 2, label: 'Motion' }), 'Motion at 10:00:00 (2 events until 10:02:00)');
  assert.equal(eventMarkText({ category: 'smart', start: at('10:00:30'), end: null, count: 1, label: 'Line crossing' }), 'Smart event at 10:00:30 (Line crossing)');
  assert.equal(eventMarkText({ category: 'motion', start: at('10:00:00'), end: at('10:00:20'), count: 1, label: 'Motion' }), 'Motion at 10:00:00 (until 10:00:20)');
  assert.equal(eventMarkText({ category: 'odd', start: at('09:00:00'), end: null, count: 1, label: '' }), 'Event at 09:00:00');
  assert.equal(bookmarkMarkText({ note: 'Van  at\nthe gate' }, at('10:15:00'), at('10:20:00')), 'Bookmark 10:15:00–10:20:00: Van at the gate');
  assert.equal(bookmarkMarkText({ note: '' }, at('10:15:00'), null), 'Bookmark 10:15:00');
  assert.match(bookmarkMarkText({ note: 'x'.repeat(200) }, at('10:15:00'), null), /^Bookmark 10:15:00: x{79}…$/);
});

test('the summary under the bar says what is shown, hidden or broken', () => {
  assert.equal(marksSummary({ shown: 1, filterId: 'all' }), '1 event on the bar. Click one to play from there.');
  assert.match(marksSummary({ shown: 3, filterId: 'motion', truncated: true, notes: ['Only motion is logged.'] }), /^3 events.*some may be missing\. Only motion is logged\.$/);
  assert.equal(marksSummary({ shown: 0, filterId: 'alarm' }), 'No events of this kind on this day.');
  assert.match(marksSummary({ filterId: 'none' }), /Events are hidden/);
  assert.match(marksSummary({ failed: 'The recorder did not answer.' }), /could not be read: The recorder did not answer\.$/);
});

test('the event source asks once per camera and day, and again only when that has aged', async () => {
  // Arrange
  const asked = [];
  let clock = 0;
  const source = createEventMarkSource({
    request: async (method, url) => { asked.push(`${method} ${url}`); return { events: EVENTS, notes: [], truncated: false }; },
    now: () => clock,
    today: () => '2026-12-22',
  });
  // Act: two at once, then again, then another camera
  const [a, b] = await Promise.all([source.load({ nvrId: 'c0ffee01', cameraNo: 2, date: DAY }), source.load({ nvrId: 'c0ffee01', cameraNo: 2, date: DAY })]);
  await source.load({ nvrId: 'c0ffee01', cameraNo: 2, date: DAY });
  await source.load({ nvrId: 'c0ffee01', cameraNo: 3, date: DAY });
  // Assert
  assert.equal(a, b);
  assert.equal(asked.length, 2);
  assert.match(asked[0], /^GET api\/nvrs\/c0ffee01\/events\?from=2026-12-21T00%3A00%3A00&to=2026-12-21T23%3A59%3A59&type=all&camera=2$/);
  clock += 9 * 60_000;
  await source.load({ nvrId: 'c0ffee01', cameraNo: 2, date: DAY });
  assert.equal(asked.length, 2, 'a past day is kept 10 minutes');
  clock += 2 * 60_000;
  await source.load({ nvrId: 'c0ffee01', cameraNo: 2, date: DAY });
  assert.equal(asked.length, 3);
  assert.deepEqual(await source.load({ nvrId: 'c0ffee01', cameraNo: 2, date: 'bad' }), { events: [], notes: [], truncated: false });
  assert.equal(asked.length, 3, 'a bad day asks nothing');
});

test("today's events are kept a minute, and a failure is not kept", async () => {
  let clock = 0;
  let fail = true;
  let asked = 0;
  const source = createEventMarkSource({
    request: async () => { asked += 1; if (fail) throw new Error('No answer'); return { events: [] }; },
    now: () => clock,
    today: () => DAY,
  });
  await assert.rejects(source.load({ nvrId: 'c0ffee01', cameraNo: 1, date: DAY }), /No answer/);
  fail = false;
  await source.load({ nvrId: 'c0ffee01', cameraNo: 1, date: DAY });
  await source.load({ nvrId: 'c0ffee01', cameraNo: 1, date: DAY });
  assert.equal(asked, 2);
  clock += 61_000;
  await source.load({ nvrId: 'c0ffee01', cameraNo: 1, date: DAY });
  assert.equal(asked, 3);
});

test('mark buttons sit on the day and seek with their kind', () => {
  const restore = installFakeDom();
  try {
    const seeks = [];
    const marks = createMarks({ onSeek: (secs, kind) => seeks.push([secs, kind]), parseClock });
    marks.setDay(START);
    marks.setEvents(filterEvents(EVENTS, 'all'));
    marks.setBookmarks([
      { start: `${DAY}T12:00:00`, end: null, note: 'Delivery' },
      { start: `${DAY}T15:00:00`, end: `${DAY}T15:30:00`, note: '' },
      { start: '2026-12-20T12:00:00', end: null, note: 'Other day' },
    ]);
    const buttons = marks.element.querySelectorAll('button.rec-mark');
    assert.equal(buttons.length, 5);
    const pins = marks.element.querySelectorAll('.rec-mark-bookmark');
    assert.equal(pins.length, 2);
    assert.ok(pins[1].classList.contains('rec-mark-range'));
    assert.match(pins[0].getAttribute('style'), /^left:50%;$/);
    assert.match(pins[0].getAttribute('aria-label'), /Bookmark 12:00:00: Delivery\. Play from here/);
    pins[0].click();
    marks.element.querySelector('.rec-mark-motion').click();
    assert.deepEqual(seeks, [[at('12:00:00'), 'bookmark'], [at('10:00:00'), 'event']]);
    marks.clear();
    assert.equal(marks.element.querySelectorAll('button.rec-mark').length, 0);
  } finally {
    restore();
  }
});

/** A day-marks strip with fakes for the events and the bookmark store. */
function dayMarksFixture({ events = async () => ({ events: EVENTS, notes: [], truncated: false }), cameraNo = 2 } = {}) {
  const calls = { events: 0, list: [], created: [], seeks: [], changed: 0 };
  const ctx = { nvrId: 'c0ffee01', cameraNo, date: DAY, dayStart: START, position: at('11:22:33') };
  const dayMarks = createDayMarks({
    getContext: () => ctx,
    onSeek: (secs, kind) => calls.seeks.push([secs, kind]),
    onChanged: () => { calls.changed += 1; },
    events: { load: async (q) => { calls.events += 1; return events(q); } },
    api: {
      list: async (q) => { calls.list.push(q); return { bookmarks: [{ id: 'aaaaaaaaaaaa', start: `${DAY}T09:00:00`, end: null, note: 'Gate left open' }] }; },
      create: async (b) => { calls.created.push(b); return b; },
    },
  });
  return { dayMarks, calls, ctx };
}

test('the strip loads the day: events, bookmarks and a plain summary; the filter redraws without asking again', async () => {
  const restore = installFakeDom();
  try {
    // Arrange
    const { dayMarks, calls } = dayMarksFixture();
    // Act
    await dayMarks.load();
    // Assert
    assert.equal(calls.events, 1);
    assert.deepEqual(calls.list, [{ nvrId: 'c0ffee01', cameraNo: 2, from: `${DAY}T00:00:00`, to: `${DAY}T23:59:59` }]);
    assert.equal(dayMarks.strip.querySelectorAll('.rec-mark-bookmark').length, 1);
    assert.equal(dayMarks.strip.querySelector('.rec-marks-events').children.length, 3);
    const status = dayMarks.panel.querySelector('.rec-marks-status');
    assert.match(status.textContent, /^4 events on the bar/, 'the count is of events, not of merged marks');
    const filter = dayMarks.panel.querySelector('select');
    filter.value = 'motion';
    filter.dispatch('change');
    assert.equal(dayMarks.strip.querySelector('.rec-marks-events').children.length, 1);
    assert.equal(calls.events, 1, 'the filter works on what was read');
    dayMarks.strip.querySelector('.rec-mark-bookmark').click();
    assert.deepEqual(calls.seeks, [[at('09:00:00'), 'bookmark']]);
  } finally {
    restore();
  }
});

test('a failed events read says so and still shows bookmarks; "All cameras" hides the strip', async () => {
  const restore = installFakeDom();
  try {
    const { dayMarks } = dayMarksFixture({ events: async () => { throw new Error('The recorder did not answer.'); } });
    await dayMarks.load();
    assert.match(dayMarks.panel.querySelector('.rec-marks-status').textContent, /could not be read: The recorder did not answer\./);
    assert.equal(dayMarks.strip.querySelectorAll('.rec-mark-bookmark').length, 1);
    const all = dayMarksFixture({ cameraNo: 'all' });
    await all.dayMarks.load();
    assert.equal(all.dayMarks.panel.hidden, true);
    assert.equal(all.dayMarks.strip.hidden, true);
    assert.equal(all.calls.events + all.calls.list.length, 0);
  } finally {
    restore();
  }
});

test('"Bookmark this moment" opens the form at the playing time and saves to the store', async () => {
  const restore = installFakeDom();
  try {
    const { dayMarks, calls } = dayMarksFixture();
    await dayMarks.load();
    dayMarks.panel.querySelectorAll('button').find((b) => b.textContent === 'Bookmark this moment').click();
    const form = dayMarks.panel.querySelector('form');
    assert.equal(form.hidden, false);
    const [from] = form.querySelectorAll('input');
    assert.equal(from.value, '11:22:33');
    form.querySelector('textarea').value = 'Someone at the door';
    form.dispatch('submit');
    await settle();
    assert.deepEqual(calls.created, [{ nvrId: 'c0ffee01', cameraNo: 2, start: `${DAY}T11:22:33`, end: null, note: 'Someone at the door' }]);
    assert.equal(calls.changed, 1);
    assert.match(dayMarks.panel.querySelector('.rec-marks-status').textContent, /Bookmark saved at 11:22:33/);
    dayMarks.clear();
    assert.equal(dayMarks.strip.querySelectorAll('button').length, 0);
  } finally {
    restore();
  }
});
