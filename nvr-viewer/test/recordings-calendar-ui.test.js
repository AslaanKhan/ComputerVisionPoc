// The month calendar on the Recordings page (public/js/recordings/month-calendar.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installFakeDom } from './helpers/fake-dom.js';
import {
  createMonthCalendar, dayLabel, daysInMonth, monthGrid, moveDate, shiftMonth, summaryText,
} from '../public/js/recordings/month-calendar.js';
import { createRecordingsApi } from '../public/js/recordings/rec-api.js';

const TODAY = '2026-12-21';
const flush = () => new Promise((r) => setImmediate(r));
const dayButtons = (cal) => cal.element.querySelectorAll('button.rec-cal-day');
const button = (cal, date) => dayButtons(cal).find((b) => b.getAttribute('data-date') === date);

test('months are laid out Monday first, and moved through by month and by key', () => {
  const dec = monthGrid('2026-12'); // 1 Dec 2026 is a Tuesday
  assert.deepEqual(dec[0], [null, 1, 2, 3, 4, 5, 6]);
  assert.deepEqual(dec[dec.length - 1], [28, 29, 30, 31, null, null, null]);
  const feb = monthGrid('2026-02'); // 1 Feb 2026 is a Sunday: alone in its first week
  assert.equal(feb.length, 5);
  assert.deepEqual(feb[0], [null, null, null, null, null, null, 1]);
  assert.equal(daysInMonth('2028-02'), 29);
  assert.equal(shiftMonth('2026-12', 1), '2027-01');
  assert.equal(shiftMonth('2026-01', -1), '2025-12');
  assert.equal(moveDate('2026-12-21', 'ArrowRight'), '2026-12-22');
  assert.equal(moveDate('2026-12-01', 'ArrowLeft'), '2026-11-30');
  assert.equal(moveDate('2026-12-21', 'ArrowUp'), '2026-12-14');
  assert.equal(moveDate('2026-12-30', 'ArrowDown'), '2027-01-06');
  assert.equal(moveDate('2026-12-23', 'Home'), '2026-12-21', 'Wednesday back to Monday');
  assert.equal(moveDate('2026-12-23', 'End'), '2026-12-27');
  assert.equal(moveDate('2026-03-31', 'PageUp'), '2026-02-28');
  assert.equal(moveDate('2026-12-21', 'Tab'), null);
});

test('day buttons and the summary read plainly', () => {
  assert.match(dayLabel('2026-12-21', { has: true, isToday: true }), /21.*today, has recordings$/);
  assert.match(dayLabel('2026-12-20', { has: false, isToday: false }), /no recordings$/);
  assert.doesNotMatch(dayLabel('2026-12-20', { has: null, isToday: false }), /recordings/);
  assert.equal(summaryText({ days: [11, 12, 21], source: 'fast' }), 'Recordings on 3 days this month.');
  assert.equal(summaryText({ days: [21], source: 'fallback' }), 'Recordings on 1 day this month. (Checked day by day.)');
  assert.equal(summaryText({ days: [] }), 'Nothing was recorded this month.');
});

test('the calendar marks recorded days and today, and a click opens that day', async () => {
  const restore = installFakeDom();
  try {
    const asked = [];
    const picked = [];
    let answer = Promise.resolve({ days: [11, 12, 21], source: 'fast' });
    const cal = createMonthCalendar({ load: (month) => { asked.push(month); return answer; }, onPick: (d) => picked.push(d), today: () => TODAY });
    cal.reload(TODAY);
    assert.equal(cal.status, 'loading');
    assert.equal(cal.element.getAttribute('aria-busy'), 'true');
    assert.match(cal.element.querySelector('.rec-cal-status').children[0].textContent, /Finding the days/);
    await flush();
    assert.deepEqual(asked, ['2026-12']);
    assert.equal(cal.status, 'ready');
    const has = dayButtons(cal).filter((b) => b.classList.contains('rec-cal-has')).map((b) => b.textContent);
    assert.deepEqual(has, ['11', '12', '21']);
    const today = button(cal, TODAY);
    assert.ok(today.classList.contains('rec-cal-today'));
    assert.equal(today.getAttribute('aria-current'), 'date');
    assert.equal(today.getAttribute('aria-pressed'), 'true');
    assert.equal(today.getAttribute('tabindex'), '0', 'the chosen day takes the focus stop');
    assert.equal(button(cal, '2026-12-22').disabled, true, 'days after today cannot be picked');
    assert.equal(cal.element.querySelectorAll('button.rec-cal-nav')[1].disabled, true, 'no month after this one');
    button(cal, '2026-12-11').click();
    assert.deepEqual(picked, ['2026-12-11']);
    assert.equal(button(cal, '2026-12-11').getAttribute('aria-pressed'), 'true');

    answer = Promise.reject(new Error("Couldn't reach the recorder."));
    cal.element.querySelectorAll('button.rec-cal-nav')[0].click();
    await flush();
    assert.deepEqual(asked, ['2026-12', '2026-11']);
    assert.equal(cal.status, 'error');
    assert.match(cal.element.querySelector('.rec-cal-status').children[0].textContent, /Couldn't find the days with recordings\. Couldn't reach/);
    const retry = cal.element.querySelector('button.rec-cal-retry');
    assert.equal(retry.hidden, false);
    answer = Promise.resolve({ days: [], source: 'fallback' });
    retry.click();
    await flush();
    assert.equal(cal.status, 'ready');
    assert.equal(retry.hidden, true);
  } finally {
    restore();
  }
});

test('arrow keys move between days and months; a stale answer never paints the new month', async () => {
  const restore = installFakeDom();
  try {
    const answers = new Map();
    const cal = createMonthCalendar({
      load: (month) => new Promise((resolve) => answers.set(month, resolve)), onPick() {}, today: () => TODAY,
    });
    cal.reload('2026-12-01');
    const grid = cal.element.querySelector('table');
    grid.dispatch('keydown', { key: 'ArrowLeft' });
    assert.match(cal.element.querySelector('h3').textContent, /2026/);
    assert.equal(button(cal, '2026-11-30').getAttribute('tabindex'), '0', 'focus moved into November');
    answers.get('2026-12')({ days: [1], source: 'fast' });
    await flush();
    assert.equal(cal.status, 'loading', "December's late answer is ignored");
    answers.get('2026-11')({ days: [30], source: 'fast' });
    await flush();
    assert.ok(button(cal, '2026-11-30').classList.contains('rec-cal-has'));
    grid.dispatch('keydown', { key: 'PageDown' });
    grid.dispatch('keydown', { key: 'PageDown' });
    assert.ok(!answers.has('2027-01'), 'never into a month that has not started');
  } finally {
    restore();
  }
});

test('with "All cameras" the calendar shows a hint and asks nothing', () => {
  const restore = installFakeDom();
  try {
    let asked = 0;
    const cal = createMonthCalendar({ load: async () => { asked += 1; return { days: [] }; }, onPick() {}, today: () => TODAY });
    cal.setEnabled(false, 'Choose one camera to see which days have recordings.');
    cal.show('2026-10-05');
    assert.equal(asked, 0);
    assert.match(cal.element.querySelector('.rec-cal-status').children[0].textContent, /Choose one camera/);
    assert.equal(dayButtons(cal).some((b) => b.classList.contains('rec-cal-has')), false);
  } finally {
    restore();
  }
});

test('the page asks the calendar route with the camera and month', async () => {
  const urls = [];
  const before = globalThis.fetch;
  globalThis.fetch = async (url) => { urls.push(url); return { status: 200, json: async () => ({ success: true, data: { days: [21] } }) }; };
  try {
    assert.deepEqual((await createRecordingsApi().calendar('c0ffee01', 2, '2026-12')).days, [21]);
    assert.deepEqual(urls, ['api/nvrs/c0ffee01/recordings/calendar?camera=2&month=2026-12']);
  } finally {
    globalThis.fetch = before;
  }
});

test('on the Recordings page the calendar follows the camera, and a day click loads that day', async () => {
  const restore = installFakeDom();
  const saved = { fetch: globalThis.fetch, window: globalThis.window };
  Object.assign(globalThis.document, { addEventListener() {}, removeEventListener() {}, hidden: false });
  globalThis.window = { addEventListener() {}, removeEventListener() {} };
  const urls = [];
  globalThis.fetch = async (url) => {
    urls.push(url);
    const data = url.includes('/support') ? { search: true, playback: false, message: '' }
      : url.includes('/cameras') ? { cameras: [{ cameraNo: 1, name: 'Gate' }, { cameraNo: 2, name: 'Meeting Room 1' }] }
        : url.includes('/calendar') ? { days: [11, 12, 21], source: 'fast', cached: false }
          : url.includes('previews') ? { enabled: false } : { cameras: [{ cameraNo: 1, segments: [] }], clips: [], jobs: [] };
    return { status: 200, json: async () => ({ success: true, data }) };
  };
  const settle = async () => { for (let i = 0; i < 20; i += 1) await flush(); };
  try {
    const { mountRecordings } = await import('../public/js/recordings/index.js');
    const { FakeElement } = await import('./helpers/fake-dom.js');
    const container = new FakeElement('div');
    mountRecordings(container, { nvrs: [{ id: 'c0ffee01', name: 'Office' }] });
    await settle();
    const cal = container.querySelector('.rec-cal');
    assert.equal(cal.hidden, false);
    assert.ok(urls.some((u) => /recordings\/calendar\?camera=1&month=\d{4}-\d{2}$/.test(u)));
    const day11 = cal.querySelectorAll('button.rec-cal-day').find((b) => b.textContent === '11');
    assert.ok(day11.classList.contains('rec-cal-has'));
    if (!day11.disabled) {
      day11.click();
      await settle();
      assert.match(urls.filter((u) => /recordings\?/.test(u)).at(-1), /from=\d{4}-\d{2}-11T00%3A00%3A00/);
    }
    const cameraSelect = container.querySelectorAll('select')[1];
    cameraSelect.value = '2';
    cameraSelect.dispatch('change');
    await settle();
    assert.match(urls.filter((u) => u.includes('/calendar')).at(-1), /camera=2&/);
    cameraSelect.value = 'all';
    cameraSelect.dispatch('change');
    await settle();
    assert.match(cal.querySelector('.rec-cal-status').children[0].textContent, /Choose one camera/);
  } finally {
    globalThis.fetch = saved.fetch;
    globalThis.window = saved.window;
    restore();
  }
});
