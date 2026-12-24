// Recordings page fixes found on the real CP Plus recorder (public/js/recordings/{index,saved-videos}.js,
// public/js/format.js): the clock after a camera or day change, the note after a save, sizes under
// a megabyte, and answers that come back after the recorder was changed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FakeElement, installFakeDom } from './helpers/fake-dom.js';
import { bytes } from '../public/js/format.js';

const A = 'c0ffee01';
const B = 'c0ffee02';
const DAY = '2026-12-20';
const flush = () => new Promise((r) => setImmediate(r));
const settle = async () => { for (let i = 0; i < 30; i += 1) await flush(); };

test('sizes under a megabyte are shown in KB', () => {
  assert.equal(bytes(450_472), '450 KB');
  assert.equal(bytes(400), '1 KB');
  assert.equal(bytes(999_400), '999 KB');
  assert.equal(bytes(999_600), '1 MB');
  assert.equal(bytes(11_188_013), '11 MB');
  assert.equal(bytes(0), '0 MB');
  assert.equal(bytes(2e9), '2.0 GB');
});

/**
 * The page on fake recorders. `answers(url)` may return data, or a promise of data (to hold an
 * answer back); anything it leaves out gets a plain default.
 */
async function mountPage(t, { nvrs, answers = () => undefined, link = null }) {
  const restore = installFakeDom();
  const saved = { fetch: globalThis.fetch, window: globalThis.window };
  Object.assign(globalThis.document, { addEventListener() {}, removeEventListener() {}, hidden: false });
  globalThis.window = { addEventListener() {}, removeEventListener() {} };
  const urls = [];
  globalThis.fetch = async (url, opts = {}) => {
    urls.push(`${opts.method ?? 'GET'} ${url}`);
    const custom = await answers(url, opts);
    const data = custom ?? (url.includes('/support') ? { search: true, playback: true, controls: false, message: '' }
      : url.includes('/cameras') ? { cameras: [{ cameraNo: 1, name: 'Gate' }, { cameraNo: 2, name: 'Yard' }] }
        : url.includes('/calendar') ? { days: [20], source: 'fast', cached: false }
          : url.includes('bookmarks') ? { bookmarks: [] }
            : url.includes('/events') ? { events: [], notes: [], truncated: false }
              : url.includes('/playback') ? { stream: `nvr_${A}_pb_1_1766224800_abcdef`, controls: false, media: { url: '/media' } }
                : url.includes('/recordings?') ? { cameras: [{ cameraNo: 1, segments: [{ start: `${DAY}T00:00:00`, end: `${DAY}T23:00:00`, type: 'continuous' }] }] }
                  : url.includes('previews') ? { enabled: false } : { clips: [], jobs: [], available: true });
    return { status: 200, json: async () => ({ success: true, data }) };
  };
  const { mountRecordings } = await import('../public/js/recordings/index.js');
  const container = new FakeElement('div');
  const page = mountRecordings(container, { nvrs, link });
  t.after(() => {
    container.querySelectorAll('video').forEach((v) => Object.assign(v, { pause() {}, load() {} }));
    page.destroy();
    globalThis.fetch = saved.fetch;
    globalThis.window = saved.window;
    restore();
  });
  return { container, page, urls };
}

test('the clock goes back to --:--:-- when the camera or the day changes', async (t) => {
  const { container } = await mountPage(t, { nvrs: [{ id: A, name: 'Office' }], link: { nvrId: A, cameraNo: 1, at: `${DAY}T10:15:00` } });
  await settle();
  const clock = container.querySelector('div.rec-clock');
  assert.match(clock.textContent, /^10:15:00 · /, 'playing the linked moment');
  const [, cameraSelect] = container.querySelectorAll('select');
  cameraSelect.value = '2';
  cameraSelect.dispatch('change');
  assert.equal(clock.textContent, '--:--:--', 'camera 2 has not been played');
  const date = container.querySelector('input.rec-date');
  date.value = '2026-12-19';
  date.dispatch('change');
  assert.equal(clock.textContent, '--:--:--');
});

test('a day picked while the recorder is still loading does not leave the camera list empty', async (t) => {
  let release;
  const held = new Promise((r) => { release = r; });
  const { container } = await mountPage(t, {
    nvrs: [{ id: A, name: 'Office' }],
    answers: (url) => (url.includes('/support') ? held : undefined),
  });
  await settle();
  const date = container.querySelector('input.rec-date');
  date.value = '2026-12-19';
  date.dispatch('change');
  release({ search: true, playback: true, controls: false, message: '' });
  await settle();
  const [, cameraSelect] = container.querySelectorAll('select');
  assert.deepEqual(cameraSelect.children.map((o) => o.textContent), ['All cameras', 'Gate', 'Yard']);
  assert.equal(container.querySelector('div.rec-body').hidden, false, 'the timeline is shown');
});

test('a slow answer for the recorder chosen before is ignored once another is chosen', async (t) => {
  let releaseA;
  const heldA = new Promise((r) => { releaseA = r; });
  const { container } = await mountPage(t, {
    nvrs: [{ id: A, name: 'Office' }, { id: B, name: 'Depot' }],
    answers: (url) => {
      if (url.includes(`${A}/recordings/support`)) return heldA;
      if (url.includes(`${A}/cameras`)) return { cameras: [{ cameraNo: 1, name: 'Office gate' }] };
      if (url.includes(`${B}/cameras`)) return { cameras: [{ cameraNo: 1, name: 'Depot door' }] };
      return undefined;
    },
  });
  await settle();
  const [recorderSelect, cameraSelect] = container.querySelectorAll('select');
  recorderSelect.value = B;
  recorderSelect.dispatch('change');
  await settle();
  releaseA({ search: true, playback: true, controls: false, message: '' });
  await settle();
  assert.deepEqual(cameraSelect.children.map((o) => o.textContent), ['All cameras', 'Depot door']);
});

test('once the save started here is done, the note says so instead of "Saving…"', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let clips = [{ id: 'rec_c0ffee01_1_20261220T101500_aaaaaa', kind: 'rec', state: 'recording', nvrId: A, source: 1, meta: {} }];
  const { container } = await mountPage(t, {
    nvrs: [{ id: A, name: 'Office' }],
    link: { nvrId: A, cameraNo: 1, at: `${DAY}T10:15:00` },
    answers: (url, opts) => {
      if (url.endsWith('/exports') && opts.method === 'POST') return clips[0];
      if (url === 'api/clips') return { clips, available: true, maxExportSecs: 1800 };
      return undefined;
    },
  });
  await settle();
  const from = container.querySelectorAll('input').find((i) => i.getAttribute('aria-label') === 'Save from');
  const to = container.querySelectorAll('input').find((i) => i.getAttribute('aria-label') === 'Save until');
  from.value = '10:15:00';
  to.value = '10:16:00';
  container.querySelectorAll('button').find((b) => b.textContent === 'Save as MP4').click();
  await settle();
  const note = container.querySelector('div.rec-export').querySelector('span.rec-export-note');
  assert.match(note.textContent, /^Saving\. It appears below/);
  clips = [{ ...clips[0], state: 'done', size: 450_472 }];
  t.mock.timers.tick(3000); // the list is read again while a save runs
  await settle();
  assert.equal(note.textContent, 'Saved. Download it below.');
  assert.match(container.querySelector('span.rec-saved-state').textContent, /^450 KB/);
});

test('a recording the recorder stops partway plays on by itself, but not for ever', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: Date.parse('2026-12-24T12:00:00Z') });
  const { container, urls } = await mountPage(t, { nvrs: [{ id: A, name: 'Office' }], link: { nvrId: A, cameraNo: 1, at: `${DAY}T10:15:00` } });
  await settle();
  const plays = () => urls.filter((u) => u.startsWith('POST') && u.endsWith('/playback')).length;
  /** The page's player shows video for `secs`, then nothing more comes. */
  const playThenStall = async (secs) => {
    const frame = container.querySelector('iframe');
    const video = { currentTime: 0, readyState: 4, buffered: { length: 1, start: () => 0, end: () => secs } };
    frame.contentDocument = { querySelector: () => video };
    frame.dispatch('load', { target: frame });
    t.mock.timers.tick(500);
    video.currentTime = secs;
    t.mock.timers.tick(500);
    t.mock.timers.tick(13_000);
    await settle();
  };
  assert.equal(plays(), 1);
  await playThenStall(60);
  assert.equal(plays(), 2, 'it goes on from where it stopped');
  await playThenStall(60);
  assert.equal(plays(), 3);
  await playThenStall(0);
  assert.equal(plays(), 3, 'nothing came at all: it stops and says so');
});

test('"Go to" plays from the time typed, says when that starts later, and refuses an empty box', async (t) => {
  const { container } = await mountPage(t, {
    nvrs: [{ id: A, name: 'Office' }], link: { nvrId: A, cameraNo: 1, at: `${DAY}T08:00:00` },
    answers: (url) => (url.includes('/recordings?')
      ? { cameras: [{ cameraNo: 1, segments: [['00:00:00', '10:00:00'], ['12:00:00', '13:00:00']].map(([a, b]) => ({ start: `${DAY}T${a}`, end: `${DAY}T${b}`, type: 'continuous' })) }] } : undefined),
  });
  await settle();
  const clock = container.querySelector('div.rec-clock');
  const notice = container.querySelector('div.rec-notice');
  const goTo = async (time) => { container.querySelector('input.rec-goto-time').value = time; container.querySelector('form.rec-goto').dispatch('submit'); await settle(); };
  await goTo('09:30');
  assert.match(clock.textContent, /^09:30:00 /);
  assert.equal(notice.hidden, true);
  await goTo('11:00');
  assert.match(clock.textContent, /^12:00:00 /);
  assert.equal(notice.textContent, 'Nothing was recorded at 11:00:00. Playing from 12:00:00.');
  await goTo('');
  assert.equal(notice.textContent, 'Enter a time to go to.');
  await goTo('14:00');
  assert.match(container.querySelector('div.rec-status').textContent, /Nothing was recorded after 14:00:00/);
});
