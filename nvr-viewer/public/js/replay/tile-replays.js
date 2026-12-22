// Instant replay for live tiles: each live tile keeps the last minute of the video it already
// receives (see replay-buffer.js), within a memory budget shared by all tiles, and its Replay
// button plays the last 30 or 60 seconds over the tile.
import { toggleMenu } from '../ui-kit.js';
import { createRecordingsApi } from '../recordings/rec-api.js';
import { REPLAY_KEEP_SECS, createReplayBuffer } from './replay-buffer.js';
import { playerIn, tapPlayer } from './replay-tap.js';
import { openReplay } from './replay-overlay.js';

/** The most one tile keeps (about a minute of a 3 Mbit/s main stream). */
export const TILE_MAX_BYTES = 24 * 1024 * 1024;
/** The most all tiles of this page keep together; with many tiles each one keeps less. */
export const TOTAL_MAX_BYTES = 96 * 1024 * 1024;
/** The replays offered on a tile, in seconds. */
export const REPLAY_CHOICES = Object.freeze([30, 60]);
const PRUNE_MS = 10_000;
/** How often, and how long, a new tile's player page is looked for so its very first bytes are kept. */
const WATCH_EVERY_MS = 25;
const WATCH_FOR_MS = 15_000;

/** The byte budget of each tile when `count` tiles keep video. Pure, for tests. @param {number} count */
export const tileBudget = (count) => Math.min(TILE_MAX_BYTES, Math.floor(TOTAL_MAX_BYTES / Math.max(1, count)));

/** "41 s kept (2.6 MB)". Pure, for tests. @param {{ bytes: number, seconds: number }} stats */
export function keptText({ bytes, seconds }) {
  return `${Math.floor(seconds)} s kept here (${(bytes / (1024 * 1024)).toFixed(1)} MB)`;
}

/**
 * @param {{ recorder?: import('./replay-overlay.js').RecorderPlayback }} [deps]
 *   recorder: the recordings API used when the kept video is too short (the app's by default)
 */
export function createTileReplays({ recorder = createRecordingsApi() } = {}) {
  /** tile element -> { buffer, untap, player } */
  const tiles = new Map();
  let pruner = null;

  function forget(tile) {
    const entry = tiles.get(tile);
    if (!entry) return;
    entry.untap();
    entry.buffer.clear();
    tiles.delete(tile);
  }

  /** Lets go of tiles that left the page (their player is gone too). */
  function prune() {
    [...tiles.keys()].forEach((tile) => { if (!tile.isConnected) forget(tile); });
    if (!tiles.size && pruner) { clearInterval(pruner); pruner = null; }
  }

  /** Starts keeping a tile's video from its player page; a player already followed is left alone. */
  function tap(tile, frame) {
    const player = playerIn(frame);
    if (player && tiles.get(tile)?.player === player) return true;
    forget(tile);
    prune();
    if (!player) return false;
    const buffer = createReplayBuffer({ keepSecs: REPLAY_KEEP_SECS });
    const untap = tapPlayer(player, {
      onMime: (mime) => buffer.setMime(mime),
      onData: (chunk) => buffer.push(chunk, { maxBytes: tileBudget(tiles.size) }),
      onReset: () => buffer.clear(),
    });
    tiles.set(tile, { buffer, untap, player });
    pruner ??= setInterval(prune, PRUNE_MS);
    return true;
  }

  return Object.freeze({
    /**
     * Starts keeping a live tile's video; call when its player page has loaded (also after it was
     * stopped and started again).
     * @param {HTMLElement} tile @param {HTMLIFrameElement} frame
     */
    tap,
    /**
     * Looks for a new tile's player as soon as its page runs, before its "load" event: the player
     * opens its connection while the page loads, and the codecs and first segment must not be missed.
     * @param {HTMLElement} tile @param {HTMLIFrameElement} frame
     */
    watch(tile, frame) {
      const until = Date.now() + WATCH_FOR_MS;
      const look = setInterval(() => {
        if (tap(tile, frame) || Date.now() > until) clearInterval(look);
      }, WATCH_EVERY_MS);
    },
    /** What a tile keeps now (shown to admins, and measured in tests). @param {HTMLElement} tile */
    stats: (tile) => tiles.get(tile)?.buffer.stats() ?? { bytes: 0, seconds: 0 },
    /**
     * The Replay menu of a tile.
     * @param {HTMLElement} anchor @param {HTMLElement} tile
     * @param {import('./replay-overlay.js').ReplayCamera} camera @param {{ showKept?: boolean }} [opts]
     */
    menu(anchor, tile, camera, { showKept = false } = {}) {
      const kept = tiles.get(tile)?.buffer.stats() ?? { bytes: 0, seconds: 0 };
      const items = REPLAY_CHOICES.map((secs) => ({
        label: `Replay the last ${secs} seconds`, icon: 'clock-counter-clockwise',
        reason: kept.seconds >= secs - 1 ? undefined : 'Asks the recorder for it (this page has kept less so far)',
        onSelect: () => openReplay(tile, { secs, camera, recorder, snapshot: () => tiles.get(tile)?.buffer.snapshot(secs) ?? null }),
      }));
      toggleMenu(anchor, showKept ? [...items, 'separator', { label: keptText(kept), disabled: true }] : items, { label: 'Replay' });
    },
  });
}
