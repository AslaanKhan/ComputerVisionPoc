// The Motion lab panel's words and numbers, from what the lab core reports (lab-core.js info()).
import { nameOf } from './draw.js';
import { inventory as countKinds } from './objects.js';
import { colorWords } from './appearance.js';
import { facesWhy } from './faces.js';
import { LOOKS_PER_TURN } from './lab-core.js';
import { SCAN_EVERY_MS, SCAN_GRID } from './core-room.js';
import { MIN_READ_PX } from './core-faces.js';
import { aiStatus } from './ai-status.js';

const SHARP_WIDTH = 1280; // below this the stream is too small for phones and cups
const STILL_EVERY_S = 0.5;

const ms = (v) => `${v.toFixed(1)} ms`;
const seconds = (v) => `${(v / 1000).toFixed(1)} s`;
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const percent = (p) => `${Math.min(99, Math.round(p * 100))}%`;

/** "P3 person 97% · Face A · blue top, black bottom" */
export function personLine(p) {
  return [`P${p.id} person ${percent(p.bestScore)}`, p.faceName, colorWords(p.colors)].filter(Boolean).join(' · ');
}

/** The "Moving now" list: each person followed, then the moving areas no detector has named as one. */
export function movingLines(scene, namesOn) {
  if (!namesOn) return null;
  const people = scene.people.map(personLine);
  const named = scene.areas.filter((t) => t.label).map((t) => `#${t.id} ${nameOf(t)}`);
  const unnamed = scene.areas.length - named.length;
  return [...people, ...named, ...(unnamed ? [`${plural(unnamed, 'moving area')} not named yet`] : [])];
}

export function roomText(info, settings, now) {
  const room = info.room.state();
  if (info.vision.state !== 'ready') return { lines: null, when: '' };
  const next = room.busy ? 'scanning now' : `next in ${Math.max(0, Math.ceil((room.nextAt - now) / 1000))} s`;
  if (!room.scans) return { lines: null, when: room.still ? `Averaging frames for a clean picture; ${room.busy ? 'scanning now' : 'first scan in a moment'}.` : '' };
  const lines = countKinds(room.items).map((k) => `${k.count} × ${k.label} (up to ${percent(k.best)})`);
  return { lines, when: `Scanned ${Math.round((now - room.lastAt) / 1000)} s ago in ${seconds(room.lastMs)}; ${next}. Listed from ${percent(settings.showScore)} as the detector scores it.` };
}

/** What the Faces section says when it has no face to show (or why it cannot have one). */
export function facesNote(info, settings) {
  const f = info.faces;
  if (!settings.layers.faces) return 'Face finding is off. Turn on "Find and compare faces" below to read faces.';
  if (info.vision.state === 'loading') return 'Waiting for object identification to load; faces come after it.';
  if (info.vision.state === 'failed') return 'Faces are not available: object identification could not start here.';
  if (f.pausedUntil > performance.now()) return f.note;
  if (!f.engine) return f.note || 'Loading the face models (about 40 MB the first time)…';
  return facesWhy(f.tally);
}

export function savingNote(info) {
  if (info.storing) return `Faces and people are saved in the findings database on this computer (${info.store.sent} saved${info.store.queued ? `, ${info.store.queued} waiting` : ''}).`;
  if (info.store.state === 'stopped') return 'Saving to the findings database stopped after errors; faces stay in this browser\'s memory.';
  return 'Faces stay in this browser\'s memory only, and are forgotten when the lab is turned off.';
}

const UNREAD = [['noPerson', 'not on a followed person'], ['notFace', 'not sure it is a face'], ['blurry', 'too blurry'],
  ['turned', 'turned away'], ['small', 'too small'], ['poor', 'not clear'], ['unclear', 'unsure'], ['between', 'like two people'], ['taken', 'one face per person a frame']];

/** " (not read: 5 turned away, 3 unsure)" */
function unreadWhy(tally) {
  const parts = UNREAD.filter(([key]) => tally[key]).map(([key, words]) => `${tally[key]} ${words}`);
  return parts.length ? ` (not read: ${parts.join(', ')})` : '';
}

function facesRow(info, settings) {
  const f = info.faces;
  if (!settings.layers.faces) return 'off';
  if (f.pausedUntil > performance.now()) return f.note;
  if (!f.engine) return info.vision.state === 'ready' ? 'loading the face models (about 40 MB the first time)…' : '–';
  return `${ms(f.ms)} per look (${f.engine}); last look: ${f.lastPlan || '—'}, ${plural(f.found.length, 'face')}; `
    + `${f.tally.read ?? 0} of ${f.tally.seen ?? 0} seen read on this camera${unreadWhy(f.tally)}; read from ${MIN_READ_PX} px${f.note ? `. ${f.note}` : ''}`;
}

function scanRow(info, settings) {
  const room = info.room.state();
  const state = { loading: 'loading…', failed: 'not available', off: 'off' }[info.vision.state];
  if (state) return state;
  if (!room.scans) return 'waiting for the first scan';
  return `${seconds(room.lastMs)} per scan of the whole picture and ${SCAN_GRID * SCAN_GRID} quarters${settings.evenLight ? ` (light evened in ${ms(room.lightMs)})` : ''}, every ${SCAN_EVERY_MS / 1000} s; ${plural(room.raw.length, 'find')} in the last scan, ${room.items.length} listed`;
}

function namingRow(info, settings, now) {
  if (!settings.layers.names) return 'off';
  if (info.vision.state !== 'ready') return '–';
  const m = info.movers;
  return `${ms(m.ms)} per look at up to ${plural(LOOKS_PER_TURN, 'close-up')} (or the whole picture for a crowd: ${m.crowd} so far), `
    + `${m.looks.perSecond(now).toFixed(1)} looks a second; a name needs 2+ looks that agree`;
}

/** The numbers at the bottom of the panel. */
export function statsRows(info, settings, now) {
  const { result: frame, width, height } = info.lastFrame;
  const t = info.pipeline.timings();
  const mem = info.pipeline.memory();
  const room = info.room.state();
  const steps = t.grey + t.difference + t.background + t.regions + t.flow;
  const people = info.people.raw();
  return [
    ['Analysed at', `${width} × ${height} grey, ${Math.round(info.frames.perSecond(now))} frames a second (every frame the camera sends)`],
    ['Steps 1–4 per frame', `${ms(steps)} (grey ${ms(t.grey)}, change ${ms(t.difference)}, background ${ms(t.background)}, areas ${ms(t.regions)}, movement ${ms(t.flow)})`],
    ['Still picture', room.still ? `${room.still.width} × ${room.still.height}, ${room.stillCount} frames added (one every ${STILL_EVERY_S} s, ${ms(room.stillMs)} each)` : 'starting'],
    ['Room scan', scanRow(info, settings)],
    ['Naming moving things', namingRow(info, settings, now)],
    ['People', `${people.filter((p) => p.confirmed).length} followed now (${info.people.issued()} numbered on this camera); each keeps their number by place, speed and clothes colours`],
    ['Faces', facesRow(info, settings)],
    ['Quick looks at people', `${info.quick.looks.perSecond(now).toFixed(1)} a second, ${ms(info.quick.ms)} each for up to 4 people (D-FINE at 320 × 320, RF-DETR at 640 × 640)`],
    ['Detector', `${info.vision.detector?.model ?? 'loading'} on ${info.vision.detector?.engine ?? '…'}${aiWords(info)}`],
    ['Analysed a second', `${info.quick.crops.perSecond(now).toFixed(1)} person close-ups and ${info.heads.perSecond(now).toFixed(1)} heads`],
    ['Page time per frame', `${ms(info.cost.frameMs)} (cutting pictures ${ms(info.cost.syncMs)}, layer 1 and the rest ${ms(info.cost.pixelsMs)}); pixels read in a worker in ${ms(info.cost.grabMs)}`],
    ['Sharpest frames', `${info.sharp.scored} person frames scored (${ms(info.sharp.scoreMs)} each, in the worker), ${info.sharp.held} kept for use; `
      + `${info.faces.sharpHeads} of ${info.faces.heads} heads read from a sharper earlier frame`],
    ['Whole-picture shift', `${frame.shift.dx}, ${frame.shift.dy} px (what a mouse measures; 0, 0 for a fixed camera)`],
    ['Moving now', `${plural(frame.regions.length, 'moving area')}, ${info.tracks.filter((tr) => tr.confirmed).length} numbered (${info.tracker.issued()} numbers given)`],
    ['Memory', `2 frame buffers of ${mem.frameBytes.toLocaleString()} bytes, swapped ${mem.swaps.toLocaleString()} times. Layer 1 reuses all its memory.`],
  ];
}

/** How the "keep every frame" test is going ("" when it is off). */
export function everyFrameNote(info) {
  const e = info.everyFrame;
  if (e.state === 'starting') return 'Starting the test…';
  if (e.state === 'on') {
    const left = Math.ceil(e.leftMs / 60000);
    return `Keeping every frame: ${e.saved} pictures saved (${(e.bytes / 1024 / 1024).toFixed(1)} MB, about ${(e.bytesPerMinute / 1024 / 1024).toFixed(1)} MB a minute), `
      + `${e.dropped} dropped; stops in ${left} min.`;
  }
  if (e.note) return e.note;
  if (e.state === 'ended') return `Test ended: ${e.saved} pictures saved, ${e.dropped} dropped.`;
  return info.storing ? '' : 'Needs the lab server\'s findings database (local lab only).';
}

/** "; now: AI service unreachable…" when the AI is not answering as it should, else "". */
function aiWords(info) {
  const ai = aiStatus(info.vision);
  return ai.text && ai.level !== 'loading' ? `; now: ${ai.text}` : '';
}

/** The line at the top: a fresh notice, the AI not answering as it should, what went wrong, or what the lab is doing. */
export function statusLine(info, notice) {
  if (notice) return notice;
  const ai = aiStatus(info.vision);
  if (ai.level === 'down' || ai.level === 'degraded') return `${ai.text[0].toUpperCase()}${ai.text.slice(1)}.`;
  const light = info.lastFrame?.result.lightChanged ? 'Light changed: relearning the scene. ' : '';
  const say = `${light}${info.vision.note}${info.room.state().note ? ` ${info.room.state().note}` : ''}${info.notes.length ? ` ${info.notes.join(' ')}` : ''}`.trim();
  return say || 'Watching for movement; scanning the room every half minute.';
}

export function streamHint(video) {
  return video.videoWidth < SHARP_WIDTH
    ? `This camera is sending ${video.videoWidth} × ${video.videoHeight} (Standard). A phone is only a few pixels at that size, and faces too small to read: switch to High quality.`
    : `This camera is sending ${video.videoWidth} × ${video.videoHeight}.`;
}
