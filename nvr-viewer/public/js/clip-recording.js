// The Record button on a live tile: records what the tile shows into an MP4 on the server (at
// most the server's clip length), and downloads it when stopped. Tiles are rebuilt often, so what
// is being recorded is kept here, by recorder and stream, and every button showing it is updated.
import { el } from './dom.js';
import { icon } from './icons.js';
import { clipDuration, clipsApi, downloadClip } from './clips-api.js';

const TICK_MS = 1000;
/** The server is asked how each recording is going every this many ticks. */
const POLL_EVERY_TICKS = 3;
const MESSAGE_MS = 6000;
/** A clip that ended elsewhere stays offered for download this long. */
const OFFER_MS = 5 * 60_000;

/** "nvrId:streamId" -> { id, startedAt, maxSecs, starting?, stopping? } */
let recordings = new Map();
/** "nvrId:streamId" -> { text, until } shown on the button after something went wrong */
let messages = new Map();
/** "nvrId:streamId" -> { offer: clip id, text, until }: a clip that ended without this page stopping it */
let offers = new Map();
const buttons = new Set();
let ticker = null;
let ticks = 0;
let synced = false;

export const clipKey = (nvrId, streamId) => `${nvrId}:${streamId}`;

/**
 * What the button offers after a recording ended without this page stopping it (another tab
 * stopped it, or it reached its length): the download when the file was saved, else why not.
 * Pure, for tests.
 * @param {{ id: string, state: string, size?: number, error?: string }} clip
 * @returns {{ offer: string|null, text: string }}
 */
export function endedView(clip) {
  if (clip?.state === 'done' && clip.size > 0) {
    return { offer: clip.id, text: 'This clip was stopped (in another tab, or at its length limit). Press to download it.' };
  }
  return { offer: null, text: clip?.error || 'The clip was stopped elsewhere and was not saved.' };
}

/**
 * What a Record button shows. Pure, for tests.
 * @param {{ startedAt: number, maxSecs?: number, starting?: boolean, stopping?: boolean }|undefined} rec
 * @param {number} nowMs @param {string} [message] @param {{ offer: string|null, text: string }|null} [ended]
 * @returns {{ icon: string, label: string, title: string, recording: boolean, busy: boolean }}
 */
export function clipButtonView(rec, nowMs, message = '', ended = null) {
  if (!rec && ended?.offer) return { icon: 'download-simple', label: 'Download', title: ended.text, recording: false, busy: false };
  if (message) return { icon: 'warning', label: 'Not recorded', title: message, recording: false, busy: false };
  if (!rec) {
    return { icon: 'record', label: 'Record', title: 'Record a clip of this camera; it downloads when you stop', recording: false, busy: false };
  }
  if (rec.starting) return { icon: 'record', label: 'Starting…', title: 'Starting the recording…', recording: true, busy: true };
  if (rec.stopping) return { icon: 'stop', label: 'Saving…', title: 'Finishing the clip…', recording: true, busy: true };
  const limit = rec.maxSecs ? ` (it stops by itself after ${clipDuration(rec.maxSecs)})` : '';
  return {
    icon: 'stop', label: clipDuration((nowMs - rec.startedAt) / 1000),
    title: `Recording${limit}. Press to stop and download the clip.`, recording: true, busy: false,
  };
}

const withEntry = (map, key, value) => new Map(map).set(key, value);
const without = (map, key) => { const next = new Map(map); next.delete(key); return next; };

function render(button) {
  const key = button.dataset.clipKey;
  const note = messages.get(key);
  const offer = offers.get(key);
  const v = clipButtonView(recordings.get(key), Date.now(), note && note.until > Date.now() ? note.text : '',
    offer && offer.until > Date.now() ? offer : null);
  button.replaceChildren(icon(v.icon, { size: 14 }), el('span', { text: v.label }));
  button.dataset.icon = v.icon; // for the tile's "More" menu (tile-toolbar.js)
  // A clip being recorded, or one waiting to be downloaded, keeps its button on even a narrow tile.
  button.dataset.urgent = v.recording || v.icon !== 'record' ? '1' : '';
  button.title = v.title;
  button.setAttribute('aria-label', v.title);
  button.setAttribute('aria-pressed', String(v.recording));
  button.classList.toggle('clip-recording', v.recording);
  button.disabled = v.busy;
}

const refresh = () => {
  buttons.forEach((b) => { if (b.isConnected) render(b); else buttons.delete(b); });
};

function flash(key, text) {
  messages = withEntry(messages, key, { text, until: Date.now() + MESSAGE_MS });
  ensureTicker();
  refresh();
}

/** A recording this page stopped: downloaded when saved. */
function settle(key, clip) {
  recordings = without(recordings, key);
  if (clip?.state === 'done') downloadClip(clip.id);
  else if (clip?.state === 'failed') flash(key, clip.error || 'The clip could not be saved.');
  refresh();
}

/** A recording that ended without this page (another tab, its length limit): offered, not forced. */
function endedElsewhere(key, clip) {
  recordings = without(recordings, key);
  const ended = endedView(clip);
  if (ended.offer) offers = withEntry(offers, key, { ...ended, until: Date.now() + OFFER_MS });
  else flash(key, ended.text);
  ensureTicker();
  refresh();
}

function takeOffer(key) {
  const offer = offers.get(key);
  offers = without(offers, key);
  if (offer?.offer) downloadClip(offer.offer);
  refresh();
}

async function poll() {
  const active = [...recordings.entries()].filter(([, r]) => r.id && !r.starting && !r.stopping);
  await Promise.all(active.map(async ([key, rec]) => {
    try {
      const clip = await clipsApi.status(rec.id);
      if (clip.state !== 'recording' && recordings.get(key)?.id === rec.id) endedElsewhere(key, clip);
    } catch (err) {
      if (err.code === 'NOT_FOUND') settle(key, { state: 'failed', error: 'The clip was not saved.' });
    }
  }));
}

function tick() {
  ticks += 1;
  messages = new Map([...messages].filter(([, m]) => m.until > Date.now()));
  offers = new Map([...offers].filter(([, o]) => o.until > Date.now()));
  if (ticks % POLL_EVERY_TICKS === 0) poll();
  refresh();
  if (!recordings.size && !messages.size && !offers.size) { clearInterval(ticker); ticker = null; }
}

function ensureTicker() {
  if (!ticker) ticker = setInterval(tick, TICK_MS);
}

async function start(key, nvrId, streamId) {
  recordings = withEntry(recordings, key, { startedAt: Date.now(), starting: true });
  refresh();
  try {
    const clip = await clipsApi.startLive(nvrId, streamId);
    recordings = withEntry(recordings, key, { id: clip.id, startedAt: Date.now(), maxSecs: clip.maxSecs });
    ensureTicker();
  } catch (err) {
    recordings = without(recordings, key);
    flash(key, err.message);
  }
  refresh();
}

async function stop(key) {
  const rec = recordings.get(key);
  if (!rec?.id) return;
  recordings = withEntry(recordings, key, { ...rec, stopping: true });
  refresh();
  try {
    settle(key, await clipsApi.stop(rec.id));
  } catch (err) {
    recordings = without(recordings, key);
    flash(key, err.message);
  }
}

/** Picks up recordings already running on the server (the page was reloaded meanwhile). */
async function syncOnce() {
  if (synced) return;
  synced = true;
  try {
    const { clips = [] } = await clipsApi.list();
    clips.filter((c) => c.kind === 'live' && c.state === 'recording').forEach((c) => {
      recordings = withEntry(recordings, clipKey(c.nvrId, c.source), { id: c.id, startedAt: c.startedAt ?? Date.now(), maxSecs: c.maxSecs });
    });
    if (recordings.size) ensureTicker();
    refresh();
  } catch {
    synced = false; // asked again with the next tile
  }
}

/**
 * The Record / Stop button for a live tile.
 * @param {string} nvrId @param {string} streamId  the stream the tile shows
 * @returns {HTMLButtonElement}
 */
export function clipButton(nvrId, streamId) {
  const key = clipKey(nvrId, streamId);
  const button = el('button', {
    className: 'tile-action tile-record', attrs: { type: 'button', 'data-clip-key': key },
    on: {
      click: (e) => {
        e.stopPropagation();
        if (recordings.get(key)?.id) stop(key);
        else if (offers.has(key)) takeOffer(key);
        else if (!recordings.has(key)) start(key, nvrId, streamId);
      },
      dblclick: (e) => e.stopPropagation(),
    },
  });
  button.dataset.clipKey = key;
  buttons.add(button);
  render(button);
  syncOnce();
  return button;
}
