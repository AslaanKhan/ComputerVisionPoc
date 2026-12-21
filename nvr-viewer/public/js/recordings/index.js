// Recordings: pick a recorder, a camera and a day, see what was recorded on a 24-hour bar,
// and click it to play from that moment. The video stays on the recorder and is streamed on
// demand. Mounted by the app shell:  mountRecordings(container, { api, nvrs, onClose })
import { el } from '../dom.js';
import { createRecordingsApi } from './rec-api.js';
import { createTimeline, playableFrom, TYPE_LABELS } from './timeline.js';
import { createPlayer } from './player.js';
import { createOverview } from './overview.js';
import { attachPictureZoom } from '../tile-tools.js';
import { createSavedVideos } from './saved-videos.js';
import { createPreviewSource } from './previews.js';
import { createEventsPanel } from './events.js';
import { createSyncView } from './sync-view.js';
import { createMonthCalendar } from './month-calendar.js';
import { SPEEDS, speedLabel } from './clip-viewer.js';
import { DAY_SECS, dateOf, dayStart, formatClock, longDate, timeOfDay, today } from './clock.js';

const ALL = 'all';
const NOT_AVAILABLE = "Recordings for this recorder aren't available yet.";
const CALENDAR_HINT = 'Choose one camera to see which days have recordings.';
const STATE_TEXT = Object.freeze({
  idle: 'Click the bar below to play from that moment.',
  searching: 'Looking up what was recorded…',
  starting: 'Asking the recorder for the recording…',
  slow: 'The recorder is slow to send this recording. Still trying…',
  playing: '',
  paused: 'Paused. Press Play to carry on from here.',
  ended: 'The recording stopped here. Click the bar to play another moment.',
});
/** An event is played from a little before it, so its start is seen. */
const EVENT_LEAD_SECS = 5;
const JUMPS = Object.freeze([[-300, '−5 min'], [-30, '−30 s'], [30, '+30 s'], [300, '+5 min']]);

const option = (value, label) => el('option', { text: label, attrs: { value: String(value) } });
const cameraLabel = (c) => `${c.name || `Camera ${c.cameraNo}`}${c.online === false ? ' (offline)' : ''}`;

/** The pictures inside the stage that zoom: the live-style player, or a downloaded clip. */
export const ZOOM_MEDIA = '.rec-frame, .rec-video';
const ZOOM_STEP = 1.25;

/** The speed picker of recordings the recorder plays at any speed (CP Plus); hidden otherwise. */
function buildSpeed(onSpeed) {
  const select = el('select', {
    className: 'rec-select rec-speed', attrs: { 'aria-label': 'Playback speed', title: 'Playback speed (the recorder sends at this speed)', hidden: '' },
    on: { change: (e) => onSpeed(Number(e.target.value)) },
  }, SPEEDS.map((s) => el('option', { text: speedLabel(s), attrs: { value: String(s) } })));
  select.value = '1';
  return select;
}

/** The controls row: play/pause, jumps, speed, zoom and the clock. */
function buildControls(onToggle, onJump, onZoom, onSpeed) {
  const toggle = el('button', { className: 'rec-btn rec-btn-main', text: 'Play', attrs: { type: 'button' }, on: { click: onToggle } });
  const jumps = JUMPS.map(([secs, label]) => el('button', {
    className: 'rec-btn', text: label, attrs: { type: 'button', title: `Jump ${label}` }, on: { click: () => onJump(secs) },
  }));
  const zoomButton = (factor, label, title) => el('button', {
    className: 'rec-btn rec-btn-zoom', text: label, attrs: { type: 'button', title, 'aria-label': title }, on: { click: () => onZoom(factor) },
  });
  const zoom = el('div', { className: 'rec-zoom', attrs: { role: 'group', 'aria-label': 'Zoom into the picture' } }, [
    zoomButton(1 / ZOOM_STEP, '−', 'Zoom out'), zoomButton(ZOOM_STEP, '+', 'Zoom in (or scroll on the picture)'),
  ]);
  const clock = el('div', { className: 'rec-clock', attrs: { 'aria-live': 'off' } });
  const speed = buildSpeed(onSpeed);
  const row = el('div', { className: 'rec-controls' }, [jumps[0], jumps[1], toggle, jumps[2], jumps[3], speed, zoom, clock]);
  return { row, toggle, jumps, clock, speed };
}

/** The legend under the day bar. */
const legend = () => el('div', { className: 'rec-legend' }, ['continuous', 'motion', 'event', 'alarm'].map((t) => (
  el('span', {}, [el('i', { className: `rec-swatch rec-type-${t}` }), TYPE_LABELS[t]]))));

/**
 * The views of the section: the day timeline, the events list and several cameras together.
 * @param {(view: 'timeline'|'events'|'sync') => void} onPick
 */
function createTabs(onPick) {
  const tab = (view, label) => el('button', {
    className: 'rec-tab', text: label, attrs: { type: 'button', role: 'tab', 'aria-selected': String(view === 'timeline') },
    on: { click: () => onPick(view) },
  });
  const buttons = { timeline: tab('timeline', 'Timeline'), events: tab('events', 'Events'), sync: tab('sync', 'Several cameras') };
  const element = el('div', { className: 'rec-tabs', attrs: { role: 'tablist', 'aria-label': 'Recordings view' } }, Object.values(buttons));
  const select = (view) => Object.entries(buttons).forEach(([v, b]) => b.setAttribute('aria-selected', String(v === view)));
  return { element, select };
}

/**
 * @param {HTMLElement} container
 * @param {{ api?: object, nvrs?: { id: string, name?: string }[], onClose?: () => void }} [options]
 * @returns {{ destroy: () => void }}
 */
export function mountRecordings(container, { api: appApi = {}, nvrs = [], onClose } = {}) {
  const api = createRecordingsApi(appApi);
  const state = {
    nvrId: nvrs[0]?.id ?? '', cameras: [], cameraNo: null, date: today(), support: null, overview: null, load: 0, view: 'timeline',
  };

  const recorderSelect = el('select', { className: 'rec-select', attrs: { 'aria-label': 'Recorder' } }, nvrs.map((n) => option(n.id, n.name || n.id)));
  const cameraSelect = el('select', { className: 'rec-select', attrs: { 'aria-label': 'Camera' } });
  const dateInput = el('input', { className: 'rec-date', attrs: { type: 'date', 'aria-label': 'Day', value: state.date, max: today() } });
  const dayButton = (delta, label) => el('button', {
    className: 'rec-btn', text: label, attrs: { type: 'button', title: delta < 0 ? 'Day before' : 'Day after' }, on: { click: () => shiftDay(delta) },
  });
  const notice = el('div', { className: 'rec-notice', attrs: { role: 'status', hidden: '' } });
  const status = el('div', { className: 'rec-status', attrs: { role: 'status' } });
  const stage = el('div', { className: 'rec-stage' }, [status]);
  // Zoom into the recording like a live tile: scroll, drag, or the buttons; the badge resets it.
  const zoom = attachPictureZoom(stage, { media: ZOOM_MEDIA });
  const controls = buildControls(() => togglePlay(), (secs) => player.jump(secs), (factor) => zoom.zoomBy(factor), (rate) => player.setSpeed(rate));
  const timeline = createTimeline({ onPick: (secs) => pick(secs, timeline.spans()) });
  // Hover pictures on the day bars, when the server keeps them (NVR_APP_PREVIEWS=1).
  let previewSource = createPreviewSource();
  let previewsOn = false;
  let destroyed = false;
  api.previews().then((p) => {
    previewsOn = p?.enabled === true;
    if (!previewsOn || destroyed) return;
    // A picture may still change while it is this close to now (the server's own gap).
    previewSource = createPreviewSource({ recentMs: Number(p.maxGapMs) || undefined });
    timeline.setPreview(previewSource.forCamera(() => state.nvrId, () => state.cameraNo));
  }).catch(() => {});
  // Saving part of a recording as MP4, and every video saved on the server (live clips too).
  const saved = createSavedVideos({
    getContext: () => ({
      nvrId: state.nvrId, cameraNo: state.cameraNo, date: state.date, position: player.position(), playback: Boolean(state.support?.playback),
    }),
    recorderName: (id) => [...recorderSelect.options].find((o) => o.value === id)?.textContent ?? '',
  });
  const single = el('section', { className: 'rec-single' }, [stage, controls.row, timeline.element, legend(), saved.exportRow]);
  const many = el('section', { className: 'rec-many', attrs: { hidden: '' } });
  const body = el('div', { className: 'rec-body' }, [single, many]);
  // Which days of the month the chosen camera recorded; a day click opens that day.
  const calendar = createMonthCalendar({
    load: (month) => api.calendar(state.nvrId, state.cameraNo, month),
    onPick: (date) => pickDate(date),
  });
  const main = el('div', { className: 'rec-main' }, [body, calendar.element]);
  // Events: the recorder's own log for the chosen day and camera.
  const events = createEventsPanel({
    getContext: () => ({
      nvrId: state.nvrId, date: state.date, cameras: state.cameras, cameraNo: state.cameraNo === ALL ? null : state.cameraNo,
    }),
    onJump: (cameraNo, secs) => jumpTo(cameraNo, secs),
  });
  events.element.hidden = true;
  // Several cameras on one clock (Hikvision playback): sync-view.js.
  const sync = createSyncView({
    api,
    getContext: () => ({ nvrId: state.nvrId, date: state.date, cameras: state.cameras, support: state.support }),
  });
  sync.element.hidden = true;
  const tabs = createTabs((view) => showView(view));

  const header = el('header', { className: 'rec-head' }, [
    el('h2', { className: 'rec-title', text: 'Recordings' }),
    tabs.element,
    el('div', { className: 'rec-pickers' }, [
      el('label', { className: 'rec-field' }, [el('span', { text: 'Recorder' }), recorderSelect]),
      el('label', { className: 'rec-field' }, [el('span', { text: 'Camera' }), cameraSelect]),
      el('div', { className: 'rec-field' }, [el('span', { text: 'Day' }), el('div', { className: 'rec-day' }, [dayButton(-1, '‹'), dateInput, dayButton(1, '›')])]),
    ]),
    onClose ? el('button', { className: 'rec-btn rec-close', text: 'Close', attrs: { type: 'button' }, on: { click: () => onClose() } }) : null,
  ]);
  const recordingsView = el('div', { className: 'rec-view' }, [notice, main, saved.savedSection]);
  const root = el('div', { className: 'rec-root' }, [header, recordingsView, events.element, sync.element]);
  container.append(root);

  const player = createPlayer(stage, {
    open: (start) => api.play(state.nvrId, state.cameraNo, formatClock(start)),
    // The recorder is read from the stream name: the picker may already show another one.
    close: (stream) => api.stop(stream.split('_')[1], stream),
    control: (stream, change) => api.control(stream.split('_')[1], stream, change),
    onState: (s, message) => { showState(s, message); if (s === 'ended') carryOn(); },
    onPosition: (secs) => {
      controls.clock.textContent = `${timeOfDay(secs)} · ${longDate(dateOf(secs))}`;
      if (dateOf(secs) === state.date) timeline.setPlayhead(secs);
    },
  });

  function showState(s, message) {
    status.textContent = s === 'error' ? message || 'This recording could not be played.' : STATE_TEXT[s] ?? '';
    status.hidden = s === 'playing';
    status.classList.toggle('rec-status-error', s === 'error');
    stage.classList.toggle('rec-stage-playing', s === 'playing');
    if (s === 'starting') zoom.reset(); // a new picture starts whole
    controls.toggle.textContent = s === 'playing' || s === 'starting' || s === 'slow' ? 'Pause' : 'Play';
  }

  function showNotice(text) {
    notice.textContent = text;
    notice.hidden = !text;
  }

  function setPlayable(on) {
    [controls.toggle, ...controls.jumps].forEach((b) => { b.disabled = !on; });
    // The speed is the recorder's to set: only where it plays recordings at any speed (CP Plus).
    controls.speed.hidden = !state.support?.controls;
    controls.speed.disabled = !on;
  }

  /**
   * A CP Plus recording plays to the end of its file (as the recorder's own app does): the next
   * recorded part then starts by itself, as long as playback moved on since the last time.
   */
  let carriedFrom = null;
  function carryOn() {
    if (!state.support?.controls || state.view !== 'timeline') return;
    const at = player.position();
    const next = at === null ? null : playableFrom(timeline.spans(), at + 1);
    if (next === null || (carriedFrom !== null && next <= carriedFrom + 5)) return;
    carriedFrom = next;
    player.play(next);
  }

  function togglePlay() {
    if (player.isActive() && !player.isPaused()) { player.pause(); return; }
    if (player.position() !== null) { player.resume(); return; }
    const first = timeline.spans()[0];
    if (first) pick(first.start, timeline.spans());
  }

  function pick(secs, spans) {
    if (!state.support?.playback) { showNotice(state.support?.message || NOT_AVAILABLE); return; }
    const from = playableFrom(spans, secs);
    if (from === null) { showState('error', `Nothing was recorded after ${timeOfDay(secs)} on this day.`); return; }
    carriedFrom = null;
    player.play(from);
  }

  /** Shows the timeline, the events list or several cameras. @param {'timeline'|'events'|'sync'} view */
  function showView(view) {
    const was = state.view;
    state.view = view;
    recordingsView.hidden = view !== 'timeline';
    events.element.hidden = view !== 'events';
    sync.element.hidden = view !== 'sync';
    tabs.select(view);
    if (view !== 'timeline') player.stop();
    if (was === 'sync' && view !== 'sync') sync.leave();
    if (view === 'events') events.load();
    if (view === 'sync') sync.enter();
  }

  /** From an event: the timeline of its camera and day, playing from just before it. */
  function jumpTo(cameraNo, secs) {
    showView('timeline');
    state.cameraNo = cameraNo;
    cameraSelect.value = String(cameraNo);
    state.date = dateOf(secs);
    dateInput.value = state.date;
    refreshCalendar();
    const from = Math.max(dayStart(state.date), secs - EVENT_LEAD_SECS);
    loadDay().then((current) => { if (current) pick(from, timeline.spans()); });
  }

  /** What the page shows changed (recorder, camera or day): the events list follows. */
  function refreshEvents() {
    if (state.view === 'events') events.load();
    if (state.view === 'sync') sync.enter();
  }

  /** The calendar follows the chosen recorder and camera (one camera at a time). */
  function refreshCalendar() {
    const on = Boolean(state.nvrId && state.support?.search && state.cameraNo !== ALL && state.cameraNo !== null);
    calendar.element.hidden = !state.support?.search;
    calendar.setEnabled(on, state.cameraNo === ALL ? CALENDAR_HINT : '');
    if (on) calendar.reload(state.date);
  }

  /** A day picked on the calendar. @param {string} date */
  function pickDate(date) {
    if (dayStart(date) === null || date > today()) return;
    state.date = date;
    dateInput.value = date;
    loadDay();
    refreshEvents();
  }

  function shiftDay(delta) {
    const start = dayStart(state.date);
    if (start === null) return;
    const next = dateOf(start + delta * DAY_SECS);
    if (next > today()) return;
    dateInput.value = next;
    state.date = next;
    calendar.show(next);
    loadDay();
    refreshEvents();
  }

  /** Loads the chosen day; resolves true when it is still what the page shows. */
  async function loadDay() {
    const mine = ++state.load;
    player.stop();
    timeline.setPlayhead(null);
    state.overview?.cancel();
    const start = dayStart(state.date);
    if (start === null || !state.nvrId || !state.support?.search) return false;
    const from = formatClock(start);
    const to = formatClock(start + DAY_SECS - 1);
    const all = state.cameraNo === ALL;
    single.hidden = all;
    saved.update();
    many.hidden = !all;
    if (all) { loadOverview(start, from, to, mine); return true; }
    timeline.setDay(start, []);
    setPlayable(false);
    showState('searching');
    try {
      const found = await api.search(state.nvrId, [state.cameraNo], from, to);
      if (mine !== state.load) return false;
      const segments = found.cameras[0]?.segments ?? [];
      timeline.setDay(start, segments);
      showState('idle');
      if (!segments.length) status.textContent = `Nothing was recorded on ${longDate(state.date)}.`;
      setPlayable(Boolean(segments.length && state.support.playback));
    } catch (err) {
      if (mine === state.load) showState('error', err.message);
    }
    return mine === state.load;
  }

  function loadOverview(start, from, to, mine) {
    const progress = el('div', { className: 'rec-progress', attrs: { role: 'status' } });
    const overview = createOverview({
      cameras: state.cameras,
      dayStart: start,
      search: (cameraNos) => api.search(state.nvrId, cameraNos, from, to),
      previewFor: previewsOn ? (cameraNo) => previewSource.forCamera(() => state.nvrId, () => cameraNo) : null,
      onProgress: (done, total) => { if (mine === state.load) progress.textContent = done < total ? `Searched ${done} of ${total} cameras…` : ''; },
      onPick: (cameraNo, secs, spans) => {
        state.cameraNo = cameraNo;
        cameraSelect.value = String(cameraNo);
        refreshCalendar();
        loadDay().then((current) => { if (current) pick(secs, spans); });
      },
    });
    state.overview = overview;
    many.replaceChildren(progress, overview.element, legend());
    overview.load();
  }

  async function loadRecorder() {
    const mine = ++state.load;
    player.stop();
    showNotice('');
    state.support = null;
    cameraSelect.replaceChildren();
    body.hidden = true;
    refreshCalendar();
    if (!state.nvrId) { showNotice('Add a recorder first.'); return; }
    try {
      const support = await api.support(state.nvrId);
      if (mine !== state.load) return;
      state.support = support;
      // The camera list is needed by the events list too, even where recordings are not.
      state.cameras = (await api.cameras(state.nvrId).catch(() => [])).map((c) => ({ cameraNo: c.cameraNo, name: c.name, online: c.online }));
      if (mine !== state.load) return;
      cameraSelect.replaceChildren(option(ALL, 'All cameras'), ...state.cameras.map((c) => option(c.cameraNo, cameraLabel(c))));
      const first = state.cameras.find((c) => c.online !== false) ?? state.cameras[0];
      state.cameraNo = support.search && first ? first.cameraNo : ALL;
      cameraSelect.value = String(state.cameraNo);
      refreshEvents();
      if (!support.search) { showNotice(`${support.message || NOT_AVAILABLE} Its events are under Events.`); return; }
      if (!support.playback) showNotice(support.message);
      body.hidden = false;
      setPlayable(false);
      loadDay();
      refreshCalendar();
    } catch (err) {
      if (mine === state.load) showNotice(err.message);
    }
  }

  /** Without a recorder list from the shell, asks the server for it. */
  async function loadRecorderList() {
    try {
      const list = await api.recorders();
      recorderSelect.replaceChildren(...list.map((n) => option(n.id, n.name || n.id)));
      state.nvrId = list[0]?.id ?? '';
    } catch (err) {
      showNotice(err.message);
      return;
    }
    loadRecorder();
  }

  recorderSelect.addEventListener('change', () => { state.nvrId = recorderSelect.value; loadRecorder(); });
  cameraSelect.addEventListener('change', () => {
    state.cameraNo = cameraSelect.value === ALL ? ALL : Number(cameraSelect.value);
    loadDay();
    refreshEvents();
    refreshCalendar();
  });
  dateInput.addEventListener('change', () => {
    if (dayStart(dateInput.value) === null) return;
    state.date = dateInput.value;
    calendar.show(state.date);
    loadDay();
    refreshEvents();
  });
  const onPageHide = () => { player.stop(); sync.leave(); };
  window.addEventListener('pagehide', onPageHide);

  showState('idle');
  controls.clock.textContent = '--:--:--';
  if (nvrs.length) loadRecorder();
  else loadRecorderList();
  saved.refresh();

  return Object.freeze({
    destroy() {
      state.load += 1;
      state.overview?.cancel();
      player.stop();
      sync.leave();
      saved.destroy();
      destroyed = true;
      timeline.setPreview(null);
      previewSource.clear();
      window.removeEventListener('pagehide', onPageHide);
      root.remove();
    },
  });
}
