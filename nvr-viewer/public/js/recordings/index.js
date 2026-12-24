// Recordings: pick a recorder, a camera and a day, see what was recorded on a 24-hour bar,
// and click it to play from that moment. The video stays on the recorder and is streamed on
// demand. Mounted by the app shell:  mountRecordings(container, { api, nvrs, onClose })
import { el } from '../dom.js';
import { createRecordingsApi } from './rec-api.js';
import { createTimeline, playableFrom, skipLanding } from './timeline.js';
import { createRecordingPlayer } from './recording-player.js';
import { createOverview } from './overview.js';
import { attachPictureZoom } from '../tile-tools.js';
import { createSavedVideos } from './saved-videos.js';
import { createPreviewSource, epochToClock } from './previews.js';
import { createEventsPanel } from './events.js';
import { createSyncView } from './sync-view.js';
import { createMonthCalendar } from './month-calendar.js';
import { buildControls, createTabs, legend } from './controls.js';
import { speedLabel } from './clip-viewer.js';
import { createDayMarks } from './day-marks.js';
import { createEventMarkSource, filterEvents } from './event-marks.js';
import { bookmarkApi } from './bookmark-api.js';
import { createDaySource } from './day-source.js';
import { createFullView } from './full-view.js';
import { createAngles } from './angles.js';
import { createHeldPicture, pictureBlob, pictureName, saveBlob } from './held-picture.js';
import { caps } from '../caps.js';
import { createBookmarksPanel } from './bookmarks.js';
import { createEvidencePanel } from './evidence.js';
import { confirmDialog } from '../ui-kit.js';
import {
  DAY_SECS, dateOf, dayStart, formatClock, longDate, parseClock, timeOfDay, timeOn, today,
} from './clock.js';

const ALL = 'all';
/** The clock before anything plays. */
const NO_TIME = '--:--:--';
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
/** Playing this much later than the time asked for is said. */
const LATER_SECS = 60;
const HOLD_SPEED = 2;
const MAX_SPEED = 8;
const LINK_GONE = Object.freeze({
  recorder: 'The linked recorder is not in this app any more.',
  camera: 'The linked camera is not on this recorder any more.',
});

const option = (value, label) => el('option', { text: label, attrs: { value: String(value) } });
const cameraLabel = (c) => `${c.name || `Camera ${c.cameraNo}`}${c.online === false ? ' (offline)' : ''}`;

/** The pictures inside the stage that zoom: the live-style player, or a downloaded clip. */
export const ZOOM_MEDIA = '.rec-frame, .rec-video, .rec-held';

/**
 * @param {HTMLElement} container
 * @param {{ api?: object, nvrs?: { id: string, name?: string }[], onClose?: () => void,
 *   link?: import('../recordings-link.js').RecordingsLink|null }} [options]  link: a moment to open (a copied bookmark link)
 * @returns {{ destroy: () => void, openLink: (link: import('../recordings-link.js').RecordingsLink) => void }}
 */
export function mountRecordings(container, { api: appApi = {}, nvrs = [], onClose, link = null } = {}) {
  const api = createRecordingsApi(appApi);
  const state = {
    nvrId: nvrs[0]?.id ?? '', cameras: [], cameraNo: null, date: today(), support: null, overview: null, load: 0, recorderLoad: 0, view: 'timeline',
  };

  const recorderSelect = el('select', { className: 'rec-select', attrs: { 'aria-label': 'Recorder' } }, nvrs.map((n) => option(n.id, n.name || n.id)));
  const cameraSelect = el('select', { className: 'rec-select', attrs: { 'aria-label': 'Camera' } });
  const dateInput = el('input', { className: 'rec-date', attrs: { type: 'date', 'aria-label': 'Day', value: state.date, max: today() } });
  const dayButton = (delta, label) => el('button', {
    className: 'rec-btn', text: label, attrs: { type: 'button', title: delta < 0 ? 'Day before' : 'Day after' }, on: { click: () => shiftDay(delta) },
  });
  const notice = el('div', { className: 'rec-notice', attrs: { role: 'status', hidden: '' } });
  const status = el('div', { className: 'rec-status', attrs: { role: 'status' } });
  // The last picture stays while the recorder is asked for the next moment.
  const held = createHeldPicture();
  const stage = el('div', { className: 'rec-stage' }, [held.element, status]);
  // Zoom into the recording like a live tile: scroll, drag, or the buttons; the badge resets it.
  const zoom = attachPictureZoom(stage, { media: ZOOM_MEDIA, ownDrag: false });
  const controls = buildControls(() => togglePlay(), (secs) => player.jump(secs), (factor) => zoom.zoomBy(factor), (rate) => setSpeed(rate), (time) => goToTime(time));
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
  const recorderName = (id) => [...recorderSelect.options].find((o) => o.value === id)?.textContent ?? '';
  const cameraName = (c) => state.cameras.find((x) => x.cameraNo === c)?.name ?? '';
  // Evidence packs (video, SHA-256, certificate) made from saved recordings.
  const evidence = createEvidencePanel({
    confirm: confirmDialog, recorderName, cameraName: (nvrId, n) => (nvrId === state.nvrId ? cameraName(n) : ''),
  });
  // Saving part of a recording as MP4, and every video saved on the server (live clips too).
  const saved = createSavedVideos({
    evidence,
    getContext: () => ({
      nvrId: state.nvrId, cameraNo: state.cameraNo, date: state.date, position: player.position(), playback: Boolean(state.support?.playback),
    }),
    recorderName,
  });
  // The recorder's events and the camera's bookmarks, as marks on the day bar.
  const eventSource = createEventMarkSource();
  const dayMarks = createDayMarks({
    events: eventSource,
    getContext: () => ({
      nvrId: state.nvrId, cameraNo: state.cameraNo, date: state.date, dayStart: dayStart(state.date), position: player.position(),
    }),
    onSeek: (secs, kind) => pick(Math.max(dayStart(state.date), secs - (kind === 'event' ? EVENT_LEAD_SECS : 0)), timeline.spans()),
    onChanged: () => {
      if (state.view === 'bookmarks') bookmarks.load();
      daySource.refreshBookmarks(state.date);
    },
  });
  // The full-screen player and what its timeline knows of each day (full-view.js).
  const limit = () => epochToClock(Date.now());
  let loadedDay = null; // the day the page has read already: { key, segments }
  const dayKey = (date) => `${state.nvrId}:${state.cameraNo}:${date}`;
  const daySource = createDaySource({
    readSegments: async (date) => {
      if (loadedDay?.key === dayKey(date) && date !== today()) return loadedDay.segments;
      const start = dayStart(date);
      const found = await api.search(state.nvrId, [state.cameraNo], formatClock(start), formatClock(start + DAY_SECS - 1));
      return found.cameras[0]?.segments ?? [];
    },
    readEvents: async (date) => filterEvents((await eventSource.load({ nvrId: state.nvrId, cameraNo: state.cameraNo, date })).events, 'all'),
    readBookmarks: async (date) => {
      const start = dayStart(date);
      const found = await bookmarkApi.list({ nvrId: state.nvrId, cameraNo: state.cameraNo, from: formatClock(start), to: formatClock(start + DAY_SECS - 1) });
      return (found?.bookmarks ?? []).map((b) => ({ start: parseClock(b.start), end: b.end ? parseClock(b.end) : null }));
    },
    onChange: () => fullView.redraw(),
  });
  const fullView = createFullView({
    stage, zoom, source: daySource, limit,
    getContext: () => ({
      nvrId: state.nvrId, cameraNo: state.cameraNo, cameras: state.cameras, position: player.position(), dayStart: dayStart(state.date),
      controls: hasSpeeds(), playable: Boolean(state.support?.playback && typeof state.cameraNo === 'number' && !controls.toggle.disabled),
    }),
    togglePlay: () => togglePlay(),
    skip: (secs) => player.jump(secs),
    holdFast, toggleSound, onScreen: () => followAngles(),
    seek: (secs) => { if (dateOf(secs) === state.date) pick(secs, timeline.spans()); else jumpTo(state.cameraNo, secs, 0); },
    goTo: (secs) => goTo(secs, (text) => fullView.say(text)),
    openCamera: (cameraNo, secs) => jumpTo(cameraNo, secs, 0),
    onSpeed: (rate) => setSpeed(rate),
    addBookmark: (secs) => dayMarks.addAt(secs),
    savePicture: async () => {
      const blob = await pictureBlob(player.video(), held.current());
      if (blob) saveBlob(blob, pictureName(cameraName(state.cameraNo) || `camera-${state.cameraNo}`, player.position() ?? dayStart(state.date)));
      return Boolean(blob);
    },
    previewOf: (secs) => (previewsOn ? previewSource.forCamera(() => state.nvrId, () => state.cameraNo)(secs) : Promise.resolve(null)),
    canDownload: () => caps.can('exports.download', { nvrId: state.nvrId, cameraNo: state.cameraNo }),
    onSaved: () => saved.refresh(),
  });
  // The cameras that see the same place from another side, under the recording (angles.js).
  const angles = createAngles({
    api, formatClock, canEdit: (nvrId) => caps.can('recorders.manage', { nvrId }),
    openCamera: (cameraNo) => {
      const at = player.position();
      if (at !== null) { jumpTo(cameraNo, at, 0); return; }
      state.cameraNo = cameraNo;
      cameraSelect.value = String(cameraNo);
      loadDay();
      refreshCalendar();
    },
  });
  let isPlaying = false;
  function followAngles() {
    const position = player.position();
    if (position === null || document.hidden || fullView.isOn() || state.view !== 'timeline') { angles.rest(); return; }
    angles.follow({ position, isPlaying, rate: player.speed() });
  }
  const single = el('section', { className: 'rec-single' }, [
    fullView.element, controls.row, dayMarks.strip, timeline.element, angles.element, saved.exportRow,
  ]);
  const many = el('section', { className: 'rec-many', attrs: { hidden: '' } });
  const body = el('div', { className: 'rec-body' }, [single, many]);
  // Which days of the month the chosen camera recorded; a day click opens that day.
  const calendar = createMonthCalendar({
    load: (month) => api.calendar(state.nvrId, state.cameraNo, month),
    onPick: (date) => pickDate(date),
  });
  // Beside the video, so the picture, the day bar and what goes with them fit one screen.
  const dayTools = el('div', { className: 'rec-day-tools' }, [dayMarks.panel, angles.editButton, legend()]);
  const main = el('div', { className: 'rec-main' }, [body, el('aside', { className: 'rec-side', attrs: { 'aria-label': 'Calendar and marks' } }, [calendar.element, dayTools])]);
  // Events: the recorder's own log for the chosen day and camera.
  const events = createEventsPanel({
    getContext: () => ({
      nvrId: state.nvrId, date: state.date, cameras: state.cameras, cameraNo: state.cameraNo === ALL ? null : state.cameraNo,
    }),
    onJump: (cameraNo, secs) => jumpTo(cameraNo, secs),
  });
  events.element.hidden = true;
  // Bookmarks: the marked moments of the chosen recorder, with their notes.
  const bookmarks = createBookmarksPanel({
    getContext: () => ({ nvrId: state.nvrId, cameras: state.cameras }),
    onJump: (cameraNo, secs) => jumpTo(cameraNo, secs, 0),
    confirm: confirmDialog,
    onChanged: () => dayMarks.refreshBookmarks(),
  });
  bookmarks.element.hidden = true;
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
  const root = el('div', { className: 'rec-root' }, [header, recordingsView, events.element, bookmarks.element, sync.element]);
  container.append(root);

  /** The next recorded moment from there on, as far as this page knows. */
  const onward = (secs) => (secs > limit() ? null : playableFrom(dateOf(secs) === state.date ? timeline.spans() : daySource.around(secs).spans, secs));
  let hasSound = false;
  const showSound = () => fullView.setSound({ has: hasSound, muted: player.isMuted() });
  function toggleSound() { player.setMuted(!player.isMuted()); showSound(); }

  const player = createRecordingPlayer(stage, {
    isBuffered: () => Boolean(state.support?.buffered),
    cameraKey: () => `${state.nvrId}:${state.cameraNo}`,
    openVideo: (from, signal, isConverted) => api.video(state.nvrId, state.cameraNo, formatClock(Math.floor(from)), signal, isConverted),
    onward,
    onSound: (has) => { hasSound = has; showSound(); },
    onKind: () => setPlayable(!controls.toggle.disabled),
    open: (start) => api.play(state.nvrId, state.cameraNo, formatClock(start)),
    // The recorder is read from the stream name: the picker may already show another one.
    close: (stream) => api.stop(stream.split('_')[1], stream),
    control: (stream, change) => api.control(stream.split('_')[1], stream, change),
    status: (stream) => api.playStatus(stream.split('_')[1], stream),
    // The recorder stopped a fast playback early (some stretches only play slower): say so.
    onSlower: (from, to) => {
      controls.speed.value = String(to);
      fullView.setSpeed(to);
      showNotice(`The recorder could not play this part at ${speedLabel(from)}, so it plays on at ${speedLabel(to)}.`);
    },
    onLeave: (video) => held.take(video),
    // A skip past the end of a recorded part goes on to the next one, and never past now.
    landing: (target, delta) => skipLanding(dateOf(target) === state.date ? timeline.spans() : daySource.around(target).spans, Math.min(target, limit()), delta),
    onState: (s, message) => { showState(s, message); if (s === 'ended') carryOn(); },
    onPosition: (secs) => {
      controls.clock.textContent = `${timeOfDay(secs)} · ${longDate(dateOf(secs))}`;
      if (dateOf(secs) === state.date) timeline.setPlayhead(secs);
      fullView.setPosition(secs);
      followAngles();
    },
  });

  /** Whether recordings play at any speed here: in the page's own player, or steered by the recorder (CP Plus). */
  const hasSpeeds = () => Boolean(state.support?.playback && (player.usesBuffer() || state.support.controls));

  /**
   * Faster while the picture or the spacebar is held: 2x, or twice a speed already faster.
   * @param {boolean} on @returns {number|null} the speed now
   */
  let speedBefore = null;
  function holdFast(on) {
    if (!on) {
      if (speedBefore !== null) player.setSpeed(speedBefore);
      speedBefore = null;
      return player.speed();
    }
    if (!hasSpeeds()) return null;
    speedBefore = player.speed();
    const next = Math.min(MAX_SPEED, Math.max(HOLD_SPEED, speedBefore * HOLD_SPEED));
    player.setSpeed(next);
    return next;
  }

  /** The speed, in both places that show it. */
  function setSpeed(rate) {
    controls.speed.value = String(rate);
    fullView.setSpeed(rate);
    player.setSpeed(rate);
  }

  function showState(s, message) {
    status.textContent = s === 'error' ? message || 'This recording could not be played.' : STATE_TEXT[s] ?? '';
    status.hidden = s === 'playing';
    status.classList.toggle('rec-status-error', s === 'error');
    stage.classList.toggle('rec-stage-playing', s === 'playing');
    // Between two moments the last picture stays (a paused session the recorder steers still shows its own).
    held.show(s === 'starting' || s === 'slow' || s === 'ended' || (s === 'paused' && !player.isPaused()));
    stage.classList.toggle('rec-stage-held', held.current() !== null);
    if (s === 'playing') zoom.refresh(); // the next moment keeps the zoom
    fullView.setState(s);
    isPlaying = s === 'playing';
    if (s === 'paused') followAngles();
    else if (s === 'ended' || s === 'error' || s === 'idle') angles.rest();
    controls.toggle.textContent = s === 'playing' || s === 'starting' || s === 'slow' ? 'Pause' : 'Play';
  }

  function showNotice(text) {
    notice.textContent = text;
    notice.hidden = !text;
  }

  function setPlayable(on) {
    [controls.toggle, ...controls.jumps, ...controls.goTo].forEach((b) => { b.disabled = !on; });
    controls.speed.hidden = !hasSpeeds();
    controls.speed.disabled = !on;
    fullView.refresh();
  }

  /**
   * A recorder may stop sending before the recording ends: a CP Plus plays to the end of its file
   * (as its own app does), a Hikvision sometimes stops partway. What was recorded next then starts
   * by itself, as long as playback moved on since the last time.
   */
  let carriedFrom = null;
  function carryOn() {
    if (state.view !== 'timeline') return;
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

  /** Plays from a moment, or the next one recorded. @returns {number|null} where it plays from */
  function pick(secs, spans) {
    if (!state.support?.playback) { showNotice(state.support?.message || NOT_AVAILABLE); return null; }
    const from = playableFrom(spans, secs);
    if (from === null) { showState('error', `Nothing was recorded after ${timeOfDay(secs)} on this day.`); return null; }
    carriedFrom = null;
    player.play(from);
    return from;
  }

  /**
   * Goes to a time someone asked for, and says when the recording only starts later.
   * @param {number} secs @param {(text: string) => void} say
   */
  async function goTo(secs, say) {
    say('');
    if (secs > limit()) { say('That time has not been recorded yet.'); return; }
    // Today goes on being recorded: past what the page knows of it, it is read again.
    const isKnown = dateOf(secs) === state.date && (state.date !== today() || playableFrom(timeline.spans(), secs) !== null);
    const from = isKnown ? pick(secs, timeline.spans()) : await jumpTo(state.cameraNo, secs, 0);
    if (from !== null && from - secs >= LATER_SECS) say(`Nothing was recorded at ${timeOfDay(secs)}. Playing from ${timeOfDay(from)}.`);
  }

  /** The time typed beside the controls, on the chosen day. @param {string} time "HH:MM" */
  function goToTime(time) {
    const secs = timeOn(state.date, time);
    if (secs === null) { showNotice('Enter a time to go to.'); return; }
    goTo(secs, showNotice);
  }

  /** Shows the timeline, the events list, bookmarks or several cameras. @param {'timeline'|'events'|'bookmarks'|'sync'} view */
  function showView(view) {
    const was = state.view;
    state.view = view;
    recordingsView.hidden = view !== 'timeline';
    events.element.hidden = view !== 'events';
    bookmarks.element.hidden = view !== 'bookmarks';
    sync.element.hidden = view !== 'sync';
    tabs.select(view);
    if (view !== 'timeline') { player.stop(); angles.rest(); }
    if (was === 'sync' && view !== 'sync') sync.leave();
    if (view === 'events') events.load();
    if (view === 'bookmarks') bookmarks.load();
    if (view === 'sync') sync.enter();
  }

  /** From an event or a bookmark: the timeline of its camera and day, playing from (just before) it. @returns {Promise<number|null>} where it plays from */
  function jumpTo(cameraNo, secs, lead = EVENT_LEAD_SECS) {
    showView('timeline');
    state.cameraNo = cameraNo;
    cameraSelect.value = String(cameraNo);
    state.date = dateOf(secs);
    dateInput.value = state.date;
    refreshCalendar();
    const from = Math.max(dayStart(state.date), secs - lead);
    return loadDay().then((current) => (current ? pick(from, timeline.spans()) : null));
  }

  /** What the page shows changed (recorder, camera or day): the events list follows. */
  function refreshEvents() {
    if (state.view === 'events') events.load();
    if (state.view === 'bookmarks') bookmarks.load();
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

  /**
   * Loads the chosen day; resolves true when it loaded and is still what the page shows (a failed
   * search resolves false, so a caller does not play over the error).
   */
  async function loadDay() {
    const mine = ++state.load;
    player.stop();
    timeline.setPlayhead(null);
    controls.clock.textContent = NO_TIME; // the last camera's or day's time is not this one's
    dayMarks.clear();
    state.overview?.cancel();
    const start = dayStart(state.date);
    if (start === null || !state.nvrId || !state.support?.search) return false;
    const from = formatClock(start);
    const to = formatClock(start + DAY_SECS - 1);
    const all = state.cameraNo === ALL;
    showCamera(`${state.nvrId}:${state.cameraNo}`);
    angles.setCamera({ nvrId: state.nvrId, cameraNo: state.cameraNo, cameras: state.cameras, buffered: Boolean(state.support.buffered && state.support.playback) });
    single.hidden = all;
    dayTools.hidden = all;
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
      loadedDay = { key: dayKey(state.date), segments };
      showState('idle');
      if (!segments.length) status.textContent = `Nothing was recorded on ${longDate(state.date)}.`;
      setPlayable(Boolean(segments.length && state.support.playback));
      dayMarks.load();
    } catch (err) {
      if (mine === state.load) showState('error', err.message);
      return false;
    }
    return mine === state.load;
  }

  /** Another camera: nothing of the last one stays (its picture, zoom and days). */
  let shownCamera = '';
  function showCamera(key) {
    if (key === shownCamera) return;
    shownCamera = key;
    held.clear();
    zoom.reset();
    daySource.clear();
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

  /**
   * Loads the chosen recorder; with `target` (a copied link), opens that camera and moment.
   * @param {{ cameraNo: number, at: string }|null} [target]
   */
  async function loadRecorder(target = null) {
    // Its own count: a day load (a click on the calendar while this waits) must not cancel it,
    // which once left the camera list empty until a reload. It does cancel any day load.
    const mine = ++state.recorderLoad;
    state.load += 1;
    const stale = () => mine !== state.recorderLoad;
    player.stop();
    angles.forget();
    showNotice('');
    state.support = null;
    cameraSelect.replaceChildren();
    body.hidden = true;
    refreshCalendar();
    if (!state.nvrId) { showNotice('Add a recorder first.'); return; }
    try {
      const support = await api.support(state.nvrId);
      if (stale()) return;
      state.support = support;
      // The camera list is needed by the events list too, even where recordings are not.
      state.cameras = (await api.cameras(state.nvrId).catch(() => [])).map((c) => ({ cameraNo: c.cameraNo, name: c.name, online: c.online }));
      if (stale()) return;
      cameraSelect.replaceChildren(option(ALL, 'All cameras'), ...state.cameras.map((c) => option(c.cameraNo, cameraLabel(c))));
      const first = state.cameras.find((c) => c.online !== false) ?? state.cameras[0];
      const wanted = target && state.cameras.some((c) => c.cameraNo === target.cameraNo) ? target.cameraNo : null;
      state.cameraNo = support.search && (wanted ?? first) ? wanted ?? first.cameraNo : ALL;
      // A linked camera that is gone is said first, with whatever the recorder itself cannot do.
      const gone = target && wanted === null ? LINK_GONE.camera : '';
      const say = (text) => showNotice([gone, text].filter(Boolean).join(' '));
      if (wanted !== null) { state.date = target.at.slice(0, 10); dateInput.value = state.date; }
      cameraSelect.value = String(state.cameraNo);
      refreshEvents();
      if (!support.search) { say(`${support.message || NOT_AVAILABLE} Its events are under Events.`); return; }
      say(support.playback ? '' : support.message);
      body.hidden = false;
      setPlayable(false);
      const loaded = loadDay();
      refreshCalendar();
      if (wanted !== null) loaded.then((current) => { if (current) pick(parseClock(target.at), timeline.spans()); });
    } catch (err) {
      if (!stale()) showNotice(err.message);
    }
  }

  /**
   * Opens a moment of one camera's recordings (a copied bookmark link), on the Timeline.
   * @param {import('../recordings-link.js').RecordingsLink} target
   */
  function openLink(target) {
    if (state.view !== 'timeline') showView('timeline');
    if (![...recorderSelect.options].some((o) => o.value === target.nvrId)) { showNotice(LINK_GONE.recorder); return; }
    recorderSelect.value = target.nvrId;
    state.nvrId = target.nvrId;
    loadRecorder(target);
  }

  /** Without a recorder list from the shell, asks the server for it. */
  async function loadRecorderList(target = null) {
    try {
      const list = await api.recorders();
      recorderSelect.replaceChildren(...list.map((n) => option(n.id, n.name || n.id)));
      state.nvrId = list[0]?.id ?? '';
    } catch (err) {
      showNotice(err.message);
      return;
    }
    if (target) openLink(target);
    else loadRecorder();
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
  const onPageHide = () => { player.stop(); angles.rest(); sync.leave(); };
  window.addEventListener('pagehide', onPageHide);

  showState('idle');
  controls.clock.textContent = NO_TIME;
  if (!nvrs.length) loadRecorderList(link);
  else if (link) openLink(link);
  else loadRecorder();
  saved.refresh();

  return Object.freeze({
    openLink,
    destroy() {
      state.load += 1;
      state.recorderLoad += 1;
      dayMarks.clear();
      state.overview?.cancel();
      player.stop();
      angles.rest();
      sync.leave();
      fullView.destroy();
      saved.destroy();
      destroyed = true;
      timeline.setPreview(null);
      previewSource.clear();
      window.removeEventListener('pagehide', onPageHide);
      root.remove();
    },
  });
}
