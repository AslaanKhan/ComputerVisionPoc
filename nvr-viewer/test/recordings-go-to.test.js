// Going to a time: the panel of the full-screen player (go-to.js), the "Go to" box beside the controls,
// and the controls that leave the picture alone, paused too (full-view.js). No recorder is contacted.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FakeElement, installFakeDom } from './helpers/fake-dom.js';
import { createGoTo } from '../public/js/recordings/go-to.js';
import { buildControls } from '../public/js/recordings/controls.js';
import { DAY_SECS, parseClock, timeOn } from '../public/js/recordings/clock.js';

const at = (text) => parseClock(text);
const labelled = (root, tag, label) => root.querySelectorAll(tag).find((n) => n.getAttribute('aria-label') === label);

test('a day and a time make a moment, or nothing', () => {
  assert.equal(timeOn('2026-12-23', '14:30'), at('2026-12-23T14:30:00'));
  assert.equal(timeOn('2026-12-23', '14:30:05'), at('2026-12-23T14:30:05'));
  for (const [date, time] of [['2026-12-23', ''], ['', '14:30'], ['2026-12-23', '14'], ['x', 'y'], ['2026-12-23', undefined]]) assert.equal(timeOn(date, time), null);
});

function panel(t, { now = '2026-12-24T12:00:00' } = {}) {
  t.after(installFakeDom());
  const log = { went: [], open: [], wanted: [] };
  const spans = { '2026-12-23': [{ start: at('2026-12-23T10:00:00'), end: at('2026-12-23T11:00:00'), type: 'continuous' }] };
  const goTo = createGoTo({
    source: { want: (dates) => log.wanted.push(...dates), day: (date) => ({ spans: spans[date] ?? [] }) },
    limit: () => at(now), onGo: (secs) => log.went.push(secs), onToggle: (on) => log.open.push(on), onChange: () => undefined, previewOf: async () => null,
  });
  return { goTo, log, day: labelled(goTo.element, 'input', 'Day to go to'), time: labelled(goTo.element, 'input', 'Time to go to'), said: () => goTo.element.querySelector('.rec-full-length').textContent };
}

test('the panel opens on the moment on screen, and Go plays the time typed', (t) => {
  const { goTo, log, day, time } = panel(t);
  goTo.open(at('2026-12-23T10:05:33'));
  assert.deepEqual([day.value, time.value], ['2026-12-23', '10:05']);
  assert.deepEqual(log.wanted, ['2026-12-23']);
  assert.equal(goTo.element.querySelectorAll('.rec-span').length, 1);
  time.value = '10:45';
  goTo.element.dispatch('submit');
  assert.deepEqual(log.went, [at('2026-12-23T10:45:00')]);
  assert.deepEqual(log.open, [true, false]);
  assert.equal(goTo.isOpen(), false);
});

test('a tap on the whole-day bar goes straight there', (t) => {
  const { goTo, log } = panel(t);
  goTo.open(at('2026-12-23T10:05:33'));
  const bar = goTo.element.querySelector('.rec-bar');
  bar.dispatch('click', { clientX: bar.rect.left + bar.rect.width / 2 });
  assert.deepEqual(log.went, [at('2026-12-23T00:00:00') + DAY_SECS / 2]);
});

test('not into the future, not without a time, and the next day only once it is there', (t) => {
  const { goTo, log, day, time, said } = panel(t);
  goTo.open(at('2026-12-23T23:00:00'));
  const next = labelled(goTo.element, 'button', 'Day after');
  next.click();
  assert.equal(day.value, '2026-12-24');
  assert.equal(next.disabled, true);
  time.value = '12:01';
  goTo.element.dispatch('submit');
  assert.match(said(), /not been recorded yet/);
  time.value = '';
  goTo.element.dispatch('submit');
  assert.match(said(), /Enter a day and a time/);
  assert.deepEqual(log.went, []);
  labelled(goTo.element, 'button', 'Day before').click();
  assert.equal(day.value, '2026-12-23');
  assert.equal(said(), '');
});

test('the box beside the controls hands over the time typed', (t) => {
  t.after(installFakeDom());
  const went = [];
  const none = () => undefined;
  const controls = buildControls(none, none, none, none, (time) => went.push(time));
  controls.goTo[0].value = '08:15';
  controls.row.querySelector('.rec-goto').dispatch('submit');
  assert.deepEqual(went, ['08:15']);
  assert.equal(controls.goTo.length, 2, 'both are switched off with the other controls');
});
