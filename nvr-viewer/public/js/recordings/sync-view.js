// Several cameras played together (2 to 4; Hikvision, or CP Plus with recorder-side pause): one clock and one day bar; seek, pause
// and the jumps act on every camera. Streamed from the recorder the speed is the video's own
// (the recorder sends at that pace); "Save and play at any speed" saves the same minutes of each
// camera on this server, then plays them in step at 1/8× to 8×. See sync-clock.js.
import { el } from '../dom.js';
import { createPlayer } from './player.js';
import { createTimeline, playableFrom } from './timeline.js';
import { SPEEDS, speedLabel } from './clip-viewer.js';
import { clipsApi } from '../clips-api.js';
import { DAY_SECS, dateOf, dayStart, formatClock, longDate, timeOfDay } from './clock.js';
import { CLIP_TOLERANCE_SECS, followerSeeks, resyncPlan, sharedPosition } from './sync-clock.js';

export const MAX_SYNC_CAMERAS = 4;
const TICK_MS = 1000;
const CLIP_TICK_MS = 250;
const POLL_MS = 2000;
const JUMP_GATHER_MS = 400;
const SAVE_MINUTES = Object.freeze([1, 2, 5]);

/**
 * Which cameras the view starts with: up to `max`, online ones first, in camera order.
 * @param {{ cameraNo: number, online?: boolean|null }[]} cameras @returns {number[]}
 */
export function defaultSelection(cameras, max = 2) {
  const sorted = [...cameras].sort((a, b) => Number(a.online === false) - Number(b.online === false) || a.cameraNo - b.cameraNo);
  return sorted.slice(0, max).map((c) => c.cameraNo).sort((a, b) => a - b);
}

/**
 * Every chosen camera's recorded spans on one bar: a moment is playable when any camera has it.
 * @param {{ cameras: { segments: { start: string, end: string, type: string }[] }[] }} found
 */
export const unionSegments = (found) => found.cameras.flatMap((c) => c.segments);

/**
 * @param {{ api: ReturnType<typeof import('./rec-api.js').createRecordingsApi>,
 *   getContext: () => { nvrId: string, date: string, cameras: { cameraNo: number, name?: string, online?: boolean|null }[],
 *     support: { search: boolean, playback: boolean }|null } }} deps
 */
export function createSyncView({ api, getContext }) {
  const legend = el('legend', { text: `Cameras (2 to ${MAX_SYNC_CAMERAS})` });
  const picker = el('fieldset', { className: 'rec-sync-pick' }, [legend]);
  const grid = el('div', { className: 'rec-sync-grid' });
  const status = el('p', { className: 'rec-sync-status', attrs: { role: 'status' } });
  const clock = el('div', { className: 'rec-clock', text: '--:--:--' });
  const toggle = el('button', { className: 'rec-btn rec-btn-main', text: 'Play', attrs: { type: 'button' }, on: { click: () => togglePlay() } });
  const jump = (secs, label) => el('button', { className: 'rec-btn', text: label, attrs: { type: 'button' }, on: { click: () => jumpBy(secs) } });
  const speed = el('select', { className: 'rec-select rec-speed', attrs: { 'aria-label': 'Speed of every camera' } },
    SPEEDS.map((s) => el('option', { text: speedLabel(s), attrs: { value: String(s) } })));
  speed.value = '1';
  const minutes = el('select', { className: 'rec-select', attrs: { 'aria-label': 'Minutes to save' } },
    SAVE_MINUTES.map((m) => el('option', { text: `${m} min`, attrs: { value: String(m) } })));
  const save = el('button', { className: 'rec-btn', text: 'Save and play at any speed', attrs: { type: 'button', 'data-perm': 'exports.create', 'data-cap': 'recordings.export' }, on: { click: () => saveTogether() } });
  const back = el('button', { className: 'rec-btn', text: 'Back to the recorder', attrs: { type: 'button', hidden: '' }, on: { click: () => pick(position ?? firstSpan()) } });
  const timeline = createTimeline({ onPick: (secs) => pick(secs), label: 'Recordings of the chosen cameras' });
  const controls = el('div', { className: 'rec-controls' }, [jump(-300, '−5 min'), jump(-30, '−30 s'), toggle, jump(30, '+30 s'), jump(300, '+5 min'), speed, clock]);
  const saveRow = el('div', { className: 'rec-export' }, [minutes, save, back]);
  const element = el('section', { className: 'rec-sync' }, [picker, grid, controls, timeline.element, saveRow, status]);

  let selected = [];
  let cams = []; // stream mode: { cameraNo, player, position, state, openedAt, startupSecs, resyncs }
  let clips = null; // saved mode: { from, videos }
  let position = null;
  let paused = true;
  let timer = null;
  let jumpTimer = null;
  let load = 0;

  const ctx = () => getContext();
  const nameOf = (no) => ctx().cameras.find((c) => c.cameraNo === no)?.name || `Camera ${no}`;
  const firstSpan = () => timeline.spans()[0]?.start ?? dayStart(ctx().date);
  const say = (text) => { status.textContent = text; };

  function setSpeedEnabled(on) {
    speed.disabled = !on;
    speed.title = on ? 'Speed of every camera' : 'Streamed from the recorder, cameras play at normal speed. Save a few minutes to play them at any speed.';
    if (!on) speed.value = '1';
  }

  function renderPicker() {
    const boxes = ctx().cameras.map((c) => {
      const box = el('input', { attrs: { type: 'checkbox', value: String(c.cameraNo) } });
      box.checked = selected.includes(c.cameraNo);
      box.addEventListener('change', () => choose(c.cameraNo, box));
      return el('label', { className: 'rec-sync-cam' }, [box, el('span', { text: nameOf(c.cameraNo) })]);
    });
    picker.replaceChildren(legend, ...boxes);
  }

  function choose(cameraNo, box) {
    const next = box.checked ? [...selected, cameraNo].sort((a, b) => a - b) : selected.filter((n) => n !== cameraNo);
    if (next.length > MAX_SYNC_CAMERAS) { box.checked = false; say(`Choose at most ${MAX_SYNC_CAMERAS} cameras: each one is a stream from the recorder.`); return; }
    selected = next;
    reload();
  }

  function stopAll() {
    clearInterval(timer);
    timer = null;
    clearTimeout(jumpTimer);
    cams.forEach((c) => c.player.stop());
    cams = [];
    clips?.videos.forEach((v) => { v.pause(); v.removeAttribute('src'); });
    clips = null;
    paused = true;
    toggle.textContent = 'Play';
  }

  function stagesFor(numbers) {
    grid.className = `rec-sync-grid rec-sync-${numbers.length}`;
    return numbers.map((no) => {
      const stage = el('div', { className: 'rec-stage rec-sync-stage' });
      grid.append(el('figure', { className: 'rec-sync-cell' }, [stage, el('figcaption', { text: nameOf(no) })]));
      return stage;
    });
  }

  function onCamState(cam, state, message) {
    cam.state = state;
    if (state === 'playing' && cam.startupSecs === null) cam.startupSecs = (Date.now() - cam.openedAt) / 1000;
    if (state === 'error') say(`${nameOf(cam.cameraNo)}: ${message || 'this recording could not be played.'}`);
    if (state === 'ended') say(`${nameOf(cam.cameraNo)}: the recording stopped here.`);
  }

  function buildStreams() {
    grid.replaceChildren();
    const stages = stagesFor(selected);
    cams = selected.map((cameraNo, i) => {
      const cam = { cameraNo, player: null, position: null, state: 'idle', openedAt: 0, startupSecs: null, resyncs: 0 };
      cam.player = createPlayer(stages[i], {
        open: (start) => { cam.openedAt = Date.now(); return api.play(ctx().nvrId, cameraNo, formatClock(start), 'sub'); },
        close: (stream) => api.stop(stream.split('_')[1], stream),
        control: (stream, change) => api.control(stream.split('_')[1], stream, change),
        onState: (s, m) => onCamState(cam, s, m),
        onPosition: (secs) => { cam.position = secs; },
      });
      return cam;
    });
  }

  /** Every camera from `start`, one after another (the recorder opens one session at a time). */
  async function playStreams(start) {
    if (start === null || !selected.length) return;
    if (clips || !cams.length) { stopAll(); buildStreams(); }
    back.hidden = true;
    setSpeedEnabled(false);
    position = start;
    paused = false;
    toggle.textContent = 'Pause';
    say('Asking the recorder for every camera…');
    const mine = ++load;
    for (const cam of cams) {
      Object.assign(cam, { position: null, startupSecs: null, resyncs: 0, state: 'starting' });
      if (mine !== load) return;
      await cam.player.play(start); // eslint-disable-line no-await-in-loop
    }
    clearInterval(timer);
    timer = setInterval(streamTick, TICK_MS);
  }

  function streamTick() {
    const shared = sharedPosition(cams.map((c) => c.position));
    if (shared !== null) showPosition(shared);
    if (!cams.every((c) => c.state === 'playing')) return;
    say('');
    for (const { index, at } of resyncPlan(cams)) {
      const cam = cams[index];
      cam.resyncs += 1;
      Object.assign(cam, { position: null, startupSecs: null, state: 'starting' });
      cam.player.play(at);
    }
  }

  function showPosition(secs) {
    position = secs;
    clock.textContent = `${timeOfDay(secs)} · ${longDate(dateOf(secs))}`;
    if (dateOf(secs) === ctx().date) timeline.setPlayhead(secs);
  }

  function togglePlay() {
    if (clips) { clipsPlay(clips.videos[0].paused); return; }
    if (!paused) {
      load += 1;
      cams.forEach((c) => c.player.pause());
      paused = true;
      toggle.textContent = 'Play';
      return;
    }
    if (position !== null) playStreams(position);
    else pick(firstSpan());
  }

  function jumpBy(secs) {
    if (clips) { clips.videos[0].currentTime = Math.max(0, clips.videos[0].currentTime + secs); clipsTick(); return; }
    if (position === null) return;
    showPosition(position + secs);
    clearTimeout(jumpTimer);
    jumpTimer = setTimeout(() => playStreams(position), JUMP_GATHER_MS);
  }

  function pick(secs) {
    if (clips && secs >= clips.from && secs <= clips.from + clips.videos[0].duration) {
      clips.videos[0].currentTime = secs - clips.from;
      clipsTick();
      return;
    }
    const from = playableFrom(timeline.spans(), secs);
    if (from === null) { say(`Nothing was recorded after ${timeOfDay(secs)} on this day.`); return; }
    playStreams(from);
  }

  // Saved mode: the same minutes of each camera as MP4 on this server, played in step.
  function clipsPlay(on) {
    clips.videos.forEach((v) => { if (on) v.play().catch(() => undefined); else v.pause(); });
    toggle.textContent = on ? 'Pause' : 'Play';
  }

  function clipsTick() {
    if (!clips) return;
    const [lead, ...rest] = clips.videos;
    // At 8× the followers move 2 s between ticks: the allowed gap grows with the speed.
    const tolerance = CLIP_TOLERANCE_SECS * Math.max(1, lead.playbackRate);
    followerSeeks(lead.currentTime, rest.map((v) => v.currentTime), tolerance).forEach((t, i) => { if (t !== null) rest[i].currentTime = t; });
    rest.forEach((v) => { if (v.paused !== lead.paused) { if (lead.paused) v.pause(); else v.play().catch(() => undefined); } });
    showPosition(clips.from + Math.floor(lead.currentTime));
  }

  function showClips(ids, from) {
    stopAll();
    grid.replaceChildren();
    const stages = stagesFor(selected);
    const videos = ids.map((id, i) => {
      const video = el('video', { className: 'rec-video', attrs: { src: clipsApi.fileUrl(id), muted: '', playsinline: '', preload: 'auto' } });
      video.muted = true;
      stages[i].append(video);
      return video;
    });
    clips = { from, videos };
    setSpeedEnabled(true);
    videos.forEach((v) => { v.addEventListener('loadedmetadata', () => { v.playbackRate = Number(speed.value); }); });
    videos[0].addEventListener('ended', () => clipsPlay(false));
    back.hidden = false;
    timer = setInterval(clipsTick, CLIP_TICK_MS);
    say('Saved on this server: every camera plays in step, at any speed.');
    clipsPlay(true);
  }

  async function saveTogether() {
    const from = position ?? firstSpan();
    if (from === null || selected.length < 2) { say('Choose at least 2 cameras and a moment first.'); return; }
    const secs = Number(minutes.value) * 60;
    stopAll();
    const mine = ++load;
    const ids = [];
    try {
      for (const no of selected) {
        // eslint-disable-next-line no-await-in-loop
        ids.push((await clipsApi.startExport(ctx().nvrId, no, formatClock(from), formatClock(from + secs))).id);
      }
    } catch (err) {
      // All cameras or none: the ones already saving are stopped.
      ids.forEach((id) => clipsApi.stop(id).catch(() => undefined));
      say(err.message);
      return;
    }
    say(`Saving ${selected.length} cameras from ${timeOfDay(from)}. The recorder sends at normal speed, so this takes about ${minutes.value} min.`);
    for (;;) {
      await new Promise((r) => setTimeout(r, POLL_MS)); // eslint-disable-line no-await-in-loop
      if (mine !== load) return;
      const states = await Promise.all(ids.map((id) => clipsApi.status(id).catch(() => ({ state: 'failed' })))); // eslint-disable-line no-await-in-loop
      if (states.some((s) => s.state === 'failed')) { say(states.find((s) => s.state === 'failed').error || 'A camera could not be saved.'); return; }
      if (states.every((s) => s.state === 'done')) { showClips(ids, from); return; }
    }
  }

  speed.addEventListener('change', () => clips?.videos.forEach((v) => { v.playbackRate = Number(speed.value); }));

  /** The recorder, day or chosen cameras changed: the day bar is read again, nothing plays. */
  async function reload() {
    stopAll();
    grid.replaceChildren();
    position = null;
    clock.textContent = '--:--:--';
    setSpeedEnabled(false);
    back.hidden = true;
    const { nvrId, date, support } = ctx();
    const start = dayStart(date);
    const mine = ++load;
    timeline.setDay(start ?? 0, []);
    if (!support?.playback) { say(support ? 'Playing recordings from this recorder isn\'t available yet.' : ''); return; }
    if (selected.length < 2) { say('Choose 2 to 4 cameras to play together.'); return; }
    stagesFor(selected);
    say('Looking up what was recorded…');
    try {
      const found = await api.search(nvrId, selected, formatClock(start), formatClock(start + DAY_SECS - 1));
      if (mine !== load) return;
      timeline.setDay(start, unionSegments(found));
      say(timeline.spans().length ? 'Click the bar to play every camera from that moment.' : `Nothing was recorded on ${longDate(date)}.`);
    } catch (err) {
      if (mine === load) say(err.message);
    }
  }

  return Object.freeze({
    element,
    /** Shown: picks cameras (first time for this recorder) and reads the day. */
    enter() {
      const known = ctx().cameras.map((c) => c.cameraNo);
      selected = selected.filter((n) => known.includes(n));
      if (selected.length < 2) selected = defaultSelection(ctx().cameras);
      renderPicker();
      reload();
    },
    /** Hidden: every stream stops (the recorder sends nothing nobody watches). */
    leave() {
      load += 1;
      stopAll();
      grid.replaceChildren();
    },
  });
}
