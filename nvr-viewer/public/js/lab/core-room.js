// Layer 2, the room inventory: frames are averaged into a clean still picture (moving parts left
// out), and every half minute the detector scans it, whole and in four overlapping quarters. What
// stays put (chairs, desks, a person asleep) is listed with the detector's own score.
import { analysisSize } from './frames.js';
import { createInventory } from './inventory.js';

const STILL_WIDTH = 1280; // the still picture is kept at most this wide (full size for most streams)
const STILL_EVERY_MS = 500; // a frame is added to the still picture this often
const STILL_FRAMES = 8; // the still picture is mostly the last this many of those (about 4 s)
export const FIRST_SCAN_FRAMES = 6; // the first scan waits until this many frames are averaged
export const SCAN_EVERY_MS = 30000;
export const SCAN_GRID = 2; // whole picture + 2 × 2 overlapping quarters
const MAX_FAILURES = 3;

/**
 * @param {{ showScore: () => number, filtered: (detections: object[]) => object[], link: object }} options
 *   link: the frame worker (frame-link.js), which keeps the still picture: reading a full-size frame's
 *   pixels on the page took 20–30 ms each time
 */
export function createRoomLayer({ showScore, filtered, link }) {
  const scanned = document.createElement('canvas'); // the still picture as handed to the last scan (for the panel)
  const room = {
    still: null, stillMs: 0, stillCount: 0, lastStillAt: 0,
    inventory: createInventory({ showScore: showScore() }), items: [],
    wanted: false, busy: false, nextAt: 0, scans: 0, lastAt: 0, lastMs: 0, lightMs: 0, raw: [], failures: 0, stopped: false, note: '',
  };

  /** The frame worker added a frame to the still picture. */
  function stillAdded({ ms, count }) {
    room.stillMs = room.stillMs ? room.stillMs + (ms - room.stillMs) * 0.2 : ms;
    room.stillCount = count;
  }

  /** Adds this frame, full size, to the still picture when its time comes, leaving out what layer 1 sees moving. */
  function addFrame(video, frame, width, height, now) {
    if (frame.lightChanged) { link.post('still-reset'); room.stillCount = 0; room.wanted = true; } // lights on or off: average afresh, then scan
    if (now - room.lastStillAt < STILL_EVERY_MS) return;
    room.lastStillAt = now;
    const sw = Math.min(STILL_WIDTH, video.videoWidth);
    const { height: sh } = analysisSize(video.videoWidth, video.videoHeight, sw);
    room.still = { width: sw, height: sh };
    const mask = frame.foreground.slice();
    createImageBitmap(video, { resizeWidth: sw, resizeHeight: sh, resizeQuality: 'medium' }).then((bitmap) => {
      link.post('still-add', { bitmap, mask: { data: mask, width, height }, frames: STILL_FRAMES }, [bitmap, mask.buffer]);
    }, () => {});
  }

  const ready = () => !room.stopped && room.stillCount >= FIRST_SCAN_FRAMES;
  const due = (now) => ready() && (room.wanted || now >= room.nextAt);

  /** Lists the last scan again with a new cut-off or filter (no new scan needed). */
  function relist() {
    room.inventory = createInventory({ showScore: showScore() });
    room.items = room.scans ? room.inventory.update(filtered(room.raw)) : [];
  }

  /** One failed scan is tried again at the next turn; several in a row give the inventory up. */
  function failed(err) {
    room.failures += 1;
    if (room.failures < MAX_FAILURES) {
      room.note = `Room scan failed (${err.message}); trying again in ${SCAN_EVERY_MS / 1000} s.`;
      return;
    }
    room.stopped = true; // only the room scan stops: the motion steps and naming carry on
    room.items = [];
    room.note = `Room inventory stopped after ${MAX_FAILURES} failed scans: ${err.message}`;
  }

  /** Scans the still picture. `isCurrent()` false: the lab stopped meanwhile, and the answer is dropped. */
  async function scan(detector, { evenLight }, isCurrent) {
    room.busy = true;
    room.wanted = false;
    try {
      const { bitmap } = await link.ask('still-picture', {});
      if (!bitmap) throw new Error('no still picture yet');
      if (scanned.width !== bitmap.width || scanned.height !== bitmap.height) { scanned.width = bitmap.width; scanned.height = bitmap.height; }
      scanned.getContext('2d').drawImage(bitmap, 0, 0);
      const { detections, ms: took, lightMs } = await detector.scan(bitmap, { evenLight, grid: SCAN_GRID });
      if (!isCurrent()) return;
      Object.assign(room, { raw: detections, scans: room.scans + 1, lastAt: performance.now(), lastMs: took, lightMs, failures: 0, note: '' });
      room.items = room.inventory.update(filtered(detections));
    } catch (err) {
      if (isCurrent()) failed(err);
    } finally {
      room.busy = false;
      room.nextAt = performance.now() + SCAN_EVERY_MS;
    }
  }

  return Object.freeze({
    addFrame,
    stillAdded,
    due,
    ready,
    relist,
    scan,
    want: () => { room.wanted = true; },
    /** The scanned still picture (for the panel's stage), or null before the first scan. */
    picture: () => (room.scans ? scanned : null),
    state: () => room,
  });
}
