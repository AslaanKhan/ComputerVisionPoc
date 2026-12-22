// What every lab on one page shares: one detection worker with its models (the detector chosen in the
// panel, detector-choice.js), fair turns at it, one
// face book (a person met on one camera is known on the next), the group pictures, and one
// connection to the findings database. Made when the first lab joins and closed when the last leaves.
// The face book is read from the database at start, and again every minute and when the tab gains
// focus, so faces named, moved, merged or forgotten on another page (or the Findings page) count here.
import { createDetector } from './detector.js';
import { createTurns } from './turns.js';
import { loadChoice, saveChoice } from './detector-choice.js';
import { createFaceBook } from './face-book.js';
import { createFindingsStore } from './findings-store.js';
import { backgroundTimers } from './bg-timers.js';

const LABELS_AFTER_MS = 3000; // after new groups are saved, the database's labels are fetched this much later
const REFRESH_MS = 60 * 1000; // the face book is read again from the database this often
const MIN_REFRESH_GAP_MS = 5000; // and on focus, but not more often than this
const TURN_GAP_MS = 30; // rest between detection turns (was 80; the frame work now runs in the frame worker)
// Labs (cameras) that may look at once while the TensorRT service answers: their pictures meet in its client
// and go to the card as one batch. On WebGPU one at a time, as before.
export const NATIVE_TURN_SLOTS = 8;

let shared = null;
let users = 0;

function makeShared() {
  const notes = new Set();
  const book = createFaceBook();
  const store = createFindingsStore({ onNote: (text) => { notes.add(text); } });
  const thumbs = new Map(); // group id → { bitmap, px }: the largest face seen this session
  let labelsDue = false;
  // The rest between turns is timed by a worker: in a hidden page (a background watch tab) the page's own
  // timers wait at least a second, which held every lab on the page to about one look a second.
  const timers = backgroundTimers();
  const turns = createTurns({ gapMs: TURN_GAP_MS, setTimer: (fn, ms) => timers.setTimeout(fn, ms) });
  const onBackend = (backend) => turns.setSlots(backend === 'tensorrt' ? NATIVE_TURN_SLOTS : 1);
  const self = {
    detector: createDetector({ choice: loadChoice(), onBackend }),
    turns,
    book,
    store,
    thumbs,
    notes,
    ready: null,
    closed: false,
  };

  /** The database's own labels for groups made here ("Face N" counts across all sessions). */
  function refreshLabels() {
    if (labelsDue) return;
    labelsDue = true;
    setTimeout(() => {
      labelsDue = false;
      if (self.closed) return;
      store.labels().then((list) => list.forEach((g) => {
        const id = book.idOfDb(g.id);
        if (id !== null) book.bind(id, g.id, g.label);
      }));
    }, LABELS_AFTER_MS);
  }

  /** Another detector for every lab on this page (kept in this browser); resolves once it is loaded. */
  self.chooseDetector = async (choice) => {
    const chosen = saveChoice(choice);
    const detector = await self.detector;
    await detector.choose(chosen);
    return detector;
  };

  /** The face book group as the store sees it: its database id, and how to record a new one. */
  self.groupRef = (id) => ({
    dbId: () => book.dbIdOf(id),
    bind: (dbId) => { book.bind(id, dbId); refreshLabels(); },
  });

  // Saved groups (with names) are loaded into the face book once, before any face is read.
  self.ready = store.loadGroups().then((saved) => {
    if (self.closed || !saved.length) return;
    const now = performance.now();
    book.load(saved, { now, toLocal: (wall) => now - (Date.now() - wall) });
  });
  self.stopRefresh = startRefresh(self);
  return self;
}

/** Reads the face book again from the database every REFRESH_MS and on focus; returns a stop function. */
function startRefresh(self) {
  let busy = false;
  let lastAt = performance.now();
  async function refresh() {
    if (busy || self.closed || !self.store.isOn() || performance.now() - lastAt < MIN_REFRESH_GAP_MS) return;
    busy = true;
    lastAt = performance.now();
    try {
      await self.ready;
      const saved = await self.store.groupsNow();
      if (self.closed || saved === null) return; // not answered: try again next time, change nothing
      const now = performance.now();
      const { removed } = self.book.refresh(saved, { now, toLocal: (wall) => now - (Date.now() - wall) });
      for (const id of removed) {
        self.thumbs.get(id)?.bitmap.close();
        self.thumbs.delete(id);
      }
    } finally {
      busy = false;
    }
  }
  const timer = setInterval(refresh, REFRESH_MS);
  const onFocus = () => { refresh(); };
  const onVisible = () => { if (document.visibilityState === 'visible') refresh(); };
  globalThis.addEventListener?.('focus', onFocus);
  globalThis.document?.addEventListener('visibilitychange', onVisible);
  return () => {
    clearInterval(timer);
    globalThis.removeEventListener?.('focus', onFocus);
    globalThis.document?.removeEventListener('visibilitychange', onVisible);
  };
}

/**
 * Joins the page's shared lab parts (making them if this is the first lab).
 * @returns {{ detector: Promise<object>, turns: object, book: object, store: object, thumbs: Map<number, object>,
 *   notes: Set<string>, ready: Promise<void>, groupRef: (id: number) => object, leave: () => void }}
 */
export function joinShared() {
  shared ??= makeShared();
  users += 1;
  const mine = shared;
  let left = false;
  return Object.freeze({
    ...mine,
    leave() {
      if (left) return;
      left = true;
      users -= 1;
      if (users > 0 || shared !== mine) return;
      shared = null;
      mine.closed = true;
      mine.stopRefresh();
      mine.detector.then((d) => d.close(), () => {});
      mine.thumbs.forEach((t) => t.bitmap.close());
      mine.thumbs.clear();
      mine.store.flush();
    },
  });
}
