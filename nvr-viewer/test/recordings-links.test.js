// Bookmark links, the Bookmarks list, evidence packs and export progress on the Recordings page
// (public/js/recordings-link.js, public/js/recordings/{bookmarks,evidence,saved-videos,index}.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FakeElement, installFakeDom } from './helpers/fake-dom.js';
import { parseRecordingsLink, recordingsLinkHash, recordingsShareUrl } from '../public/js/recordings-link.js';
import { bookmarkWhen, copyText, createBookmarksPanel } from '../public/js/recordings/bookmarks.js';
import { createEvidencePanel, packLabel, packStateText } from '../public/js/recordings/evidence.js';
import { exportProgressText } from '../public/js/recordings/saved-videos.js';

const NVR = 'c0ffee01';
const flush = () => new Promise((r) => setImmediate(r));
const settle = async () => { for (let i = 0; i < 20; i += 1) await flush(); };
const byLabel = (root, prefix) => root.querySelectorAll('button').find((b) => (b.getAttribute('aria-label') ?? '').startsWith(prefix));

test('a recordings link is written and read back, and anything malformed is refused', () => {
  const link = { nvrId: NVR, cameraNo: 3, at: '2026-12-21T10:15:00' };
  const hash = recordingsLinkHash(link);
  assert.equal(hash, `#/recordings?nvr=${NVR}&cam=3&at=2026-12-21T10:15:00`);
  assert.deepEqual(parseRecordingsLink(hash), link);
  assert.deepEqual(parseRecordingsLink(`#/Recordings/?at=2026-12-21T10:15:00&cam=3&nvr=${NVR}`), link);
  const bad = [
    '', null, '#/recordings', `#/live?nvr=${NVR}&cam=3&at=2026-12-21T10:15:00`,
    `#/recordings?nvr=${NVR}&cam=3`, `#/recordings?nvr=ZZ&cam=3&at=2026-12-21T10:15:00`,
    `#/recordings?nvr=${NVR}&cam=0&at=2026-12-21T10:15:00`, `#/recordings?nvr=${NVR}&cam=1000&at=2026-12-21T10:15:00`,
    `#/recordings?nvr=${NVR}&cam=3&at=2026-06-31T10:15:00`, `#/recordings?nvr=${NVR}&cam=3&at=2026-12-21T24:00:00`,
    `#/recordings?nvr=${NVR}&cam=3&at=2026-12-21 10:15:00`, `#/recordings?nvr=${NVR}&cam=3&at=1999-12-21T10:15:00`,
  ];
  bad.forEach((h) => assert.equal(parseRecordingsLink(h), null, String(h)));
  assert.equal(recordingsLinkHash({ nvrId: 'nope', cameraNo: 3, at: '2026-12-21T10:15:00' }), '');
});

test('the copied link keeps only the app address: no login, query or old hash', () => {
  const link = { nvrId: NVR, cameraNo: 2, at: '2026-12-21T08:00:05' };
  assert.equal(
    recordingsShareUrl('https://user:pass@nvr.example:8443/app/?x=1#/live', link),
    `https://nvr.example:8443/app/#/recordings?nvr=${NVR}&cam=2&at=2026-12-21T08:00:05`,
  );
  assert.equal(recordingsShareUrl('file:///C:/app/index.html', link), '');
  assert.equal(recordingsShareUrl('https://nvr.example/', { ...link, cameraNo: 'x' }), '');
});

test('bookmark times read plainly and copying falls back to showing the link', async () => {
  assert.match(bookmarkWhen({ start: '2026-12-21T10:15:00', end: '2026-12-21T10:20:00' }), /21.*2026, 10:15:00–10:20:00$/);
  assert.match(bookmarkWhen({ start: '2026-12-21T10:15:00', end: null }), /, 10:15:00$/);
  assert.equal(bookmarkWhen({ start: 'bad' }), '');
  const copied = [];
  assert.equal((await copyText('L', { writeText: async (t) => { copied.push(t); } })).ok, true);
  assert.deepEqual(copied, ['L']);
  const refused = await copyText('L', { writeText: async () => { throw new Error('denied'); } });
  assert.deepEqual(refused, { ok: false, message: 'Copy this link: L' });
  assert.equal((await copyText('L', undefined)).ok, false);
});

test('the Bookmarks list shows the recorder\'s bookmarks; play, copy link and delete work', async () => {
  const restore = installFakeDom();
  try {
    const store = [
      { id: 'b1', nvrId: NVR, cameraNo: 2, start: '2026-12-21T10:15:00', end: null, note: 'Van at the gate' },
      { id: 'b2', nvrId: NVR, cameraNo: 9, start: '2026-12-20T08:00:00', end: '2026-12-20T08:05:00', note: '' },
    ];
    const calls = { list: [], remove: [] };
    const api = {
      list: async (q) => { calls.list.push(q); return { bookmarks: [...store] }; },
      remove: async (id) => { calls.remove.push(id); store.splice(store.findIndex((b) => b.id === id), 1); },
    };
    const jumps = [];
    let changed = 0;
    let answer = false;
    const panel = createBookmarksPanel({
      getContext: () => ({ nvrId: NVR, cameras: [{ cameraNo: 2, name: 'Gate' }] }),
      onJump: (cam, secs) => jumps.push([cam, secs]),
      confirm: async () => answer,
      onChanged: () => { changed += 1; },
      api,
      pageHref: () => 'https://nvr.example/app/#/recordings',
    });
    const status = panel.element.querySelector('p.rec-ev-status');
    await panel.load();
    assert.deepEqual(calls.list, [{ nvrId: NVR }]);
    assert.equal(status.textContent, '2 bookmarks on this recorder.');
    const items = panel.element.querySelectorAll('li.rec-bm-item');
    assert.equal(items.length, 2);
    assert.equal(items[0].querySelector('span.rec-ev-camera').textContent, 'Gate');
    assert.equal(items[1].querySelector('span.rec-ev-camera').textContent, 'Camera 9', 'a camera no longer listed keeps its number');
    assert.equal(items[1].querySelector('p.rec-bm-text').textContent, 'No note.');

    byLabel(items[0], 'Play').click();
    assert.equal(jumps.length, 1);
    assert.equal(jumps[0][0], 2);

    const copied = [];
    const before = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    Object.defineProperty(globalThis, 'navigator', { value: { clipboard: { writeText: async (t) => { copied.push(t); } } }, configurable: true });
    try {
      byLabel(items[0], 'Copy link').click();
      await settle();
    } finally {
      if (before) Object.defineProperty(globalThis, 'navigator', before); else delete globalThis.navigator;
    }
    assert.deepEqual(copied, [`https://nvr.example/app/#/recordings?nvr=${NVR}&cam=2&at=2026-12-21T10:15:00`]);
    assert.match(status.textContent, /^Link copied/);

    byLabel(items[1], 'Delete').click();
    await settle();
    assert.deepEqual(calls.remove, [], 'nothing is deleted without a yes');
    answer = true;
    byLabel(items[1], 'Delete').click();
    await settle();
    assert.deepEqual(calls.remove, ['b2']);
    assert.equal(changed, 1);
    assert.equal(status.textContent, '1 bookmark on this recorder.');

    store.splice(0);
    await panel.load();
    assert.match(status.textContent, /^No bookmarks yet/);
  } finally {
    restore();
  }
});

test('the Bookmarks list asks for a recorder first and shows a failed read', async () => {
  const restore = installFakeDom();
  try {
    let nvrId = '';
    const panel = createBookmarksPanel({
      getContext: () => ({ nvrId, cameras: [] }), onJump() {}, confirm: async () => true,
      api: { list: async () => { throw new Error("Couldn't read the bookmarks."); } },
    });
    const status = panel.element.querySelector('p.rec-ev-status');
    await panel.load();
    assert.equal(status.textContent, 'Choose a recorder.');
    nvrId = NVR;
    await panel.load();
    assert.equal(status.textContent, "Couldn't read the bookmarks.");
  } finally {
    restore();
  }
});

test('evidence packs and saved-recording progress read plainly', () => {
  assert.equal(packStateText({ state: 'waiting' }), 'Waiting for the pack before it…');
  assert.equal(packStateText({ state: 'building', step: 'watermarking' }), 'Writing the watermark on the picture…');
  assert.equal(packStateText({ state: 'building', step: 'odd' }), 'Making the pack…');
  assert.equal(packStateText({ state: 'failed', error: '' }), 'Not made.');
  assert.match(packStateText({ state: 'done', size: 2048 }), /^Ready, /);
  assert.equal(
    packLabel({ nvrId: NVR, cameraNo: 3, stamp: '20261221T100000', watermark: true }, () => 'Office'),
    'Office · Camera 3, recorded from 2026-12-21 10:00:00, with watermark',
  );
  assert.equal(packLabel({ nvrId: NVR, cameraNo: 3, stamp: '../x' }), 'Camera 3');

  const meta = { start: '2026-12-21T10:00:00', end: '2026-12-21T10:10:00' };
  assert.equal(exportProgressText({ kind: 'live', state: 'recording', receivedSecs: 5 }), '');
  assert.equal(exportProgressText({ kind: 'rec', state: 'recording', meta }), '', 'nothing until the server counts');
  assert.match(exportProgressText({ kind: 'rec', state: 'recording', receivedSecs: 120, parts: 2, meta }), / of .*\(part 2: the recorder sends it in pieces\)$/);
  assert.match(exportProgressText({ kind: 'rec', state: 'done', receivedSecs: 300, partial: true, meta }), /^Only .* arrived: the recorder sent no more$/);
  assert.equal(exportProgressText({ kind: 'rec', state: 'done', receivedSecs: 600, partial: false, meta }), '');
});

test('the evidence form sends the camera name and who exported it, and refuses < and >', async () => {
  const restore = installFakeDom();
  try {
    const created = [];
    let lists = 0;
    const api = {
      list: async () => { lists += 1; return { available: true, watermark: false, packs: [] }; },
      create: async (id, details) => { created.push([id, details]); },
      remove: async () => undefined,
      fileUrl: (id) => `api/evidence/${id}/file`,
    };
    const panel = createEvidencePanel({
      confirm: async () => true, cameraName: (nvrId, n) => (n === 4 ? 'Back door' : ''), recorderName: () => 'Office', api,
    });
    await panel.refresh();
    assert.equal(panel.element.hidden, true, 'hidden while there is nothing to show');
    panel.openFor({ id: 'clip1', nvrId: NVR, source: 4, meta: { cameraNo: 4 } }, 'Office · Camera 4');
    assert.equal(panel.element.hidden, false);
    const form = panel.element.querySelector('form');
    const [by] = form.querySelectorAll('input.rec-ev-by');
    const watermark = form.querySelectorAll('input').find((i) => i.getAttribute('type') === 'checkbox');
    assert.equal(watermark.disabled, true, 'no watermark when the server cannot make one');
    const note = form.querySelector('span.rec-export-note');

    by.value = '<script>';
    form.dispatch('submit');
    await settle();
    assert.deepEqual(created, []);
    assert.match(note.textContent, /< and >/);

    by.value = '  Asha  ';
    form.dispatch('submit');
    await settle();
    assert.deepEqual(created, [['clip1', { watermark: false, exportedBy: 'Asha', cameraName: 'Back door' }]]);
    assert.equal(form.hidden, true);
    assert.ok(lists >= 2, 'the list is read again after a pack is asked for');
    panel.destroy();
  } finally {
    restore();
  }
});

test('a copied link opens that recorder, camera and day on the Timeline; a missing recorder says so', async () => {
  const restore = installFakeDom();
  const saved = { fetch: globalThis.fetch, window: globalThis.window };
  Object.assign(globalThis.document, { addEventListener() {}, removeEventListener() {}, hidden: false });
  globalThis.window = { addEventListener() {}, removeEventListener() {} };
  const urls = [];
  globalThis.fetch = async (url) => {
    urls.push(url);
    const data = url.includes('/support') ? { search: true, playback: false, message: '' }
      : url.includes('/cameras') ? { cameras: [{ cameraNo: 1, name: 'Gate' }, { cameraNo: 2, name: 'Yard' }] }
        : url.includes('/calendar') ? { days: [20], source: 'fast', cached: false }
          : url.includes('bookmarks') ? { bookmarks: [] }
            : url.includes('/events') ? { events: [], notes: [], truncated: false }
              : url.includes('previews') ? { enabled: false } : { cameras: [{ cameraNo: 2, segments: [] }], clips: [], jobs: [] };
    return { status: 200, json: async () => ({ success: true, data }) };
  };
  try {
    const { mountRecordings } = await import('../public/js/recordings/index.js');
    const container = new FakeElement('div');
    const page = mountRecordings(container, {
      nvrs: [{ id: NVR, name: 'Office' }], link: { nvrId: NVR, cameraNo: 2, at: '2026-12-20T09:30:00' },
    });
    await settle();
    const [, cameraSelect] = container.querySelectorAll('select');
    assert.equal(cameraSelect.value, '2');
    assert.equal(container.querySelector('input.rec-date').value, '2026-12-20');
    assert.ok(urls.some((u) => /recordings\?/.test(u) && /from=2026-12-20T00%3A00%3A00/.test(u)), 'that day is searched');
    const notice = container.querySelector('div.rec-notice');

    page.openLink({ nvrId: 'deadbeef', cameraNo: 1, at: '2026-12-20T09:30:00' });
    assert.equal(notice.hidden, false);
    assert.equal(notice.textContent, 'The linked recorder is not in this app any more.');

    page.openLink({ nvrId: NVR, cameraNo: 7, at: '2026-12-20T09:30:00' });
    await settle();
    assert.equal(notice.textContent, 'The linked camera is not on this recorder any more.');
    // The fake DOM's <video> has no media methods; the page stops it on the way out.
    container.querySelectorAll('video').forEach((v) => Object.assign(v, { pause() {}, load() {} }));
    page.destroy();
  } finally {
    globalThis.fetch = saved.fetch;
    globalThis.window = saved.window;
    restore();
  }
});
