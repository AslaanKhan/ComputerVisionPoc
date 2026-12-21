// Shares one recorder live stream between every reader of it. The first reader starts the
// stream on the recorder; later readers join it. Each reader starts at a keyframe: it is
// given the current group of pictures (the last keyframe and what followed), so a picture
// appears at once instead of after the next keyframe. The stream is stopped a while after
// the last reader leaves (a reader coming back soon reuses it), or when it ends by itself.
//
// Streams are grouped (one group per recorder). A group may have at most `maxPerGroup`
// streams (running, starting or lingering); a stream nobody reads any more is stopped early
// to make room. A new stream of a full group waits for a free place: briefly for a viewer
// (then it is refused with a plain message), for as long as it wants for a brief reader (a
// still picture). Streams of one group are started one after another, each `startGapMs`
// after the previous one's first picture, never several at once (a 2×2 wall of one recorder).
import { IsapiError } from '../isapi/client.js';
import { logger as defaultLogger } from '../logger.js';

export const DEFAULT_IDLE_MS = 30_000;
/** A group of pictures bigger than this is not kept (a new reader then waits for a keyframe). */
export const MAX_GOP_BYTES = 8 * 1024 * 1024;
/** A stream only still pictures asked for is stopped this soon after the last one. */
export const BRIEF_IDLE_MS = 5_000;
/** How long a viewer waits for a free place before being told the recorder is busy. */
export const VIEWER_WAIT_MS = 2_000;
/** The next start of a group does not wait longer than this for the previous one's first picture. */
export const FIRST_FRAME_WAIT_MS = 10_000;

/** @typedef {import('./cpav.js').AvPacket} AvPacket */
/** @typedef {{ on: Function, removeListener: Function, stop: () => void, closed?: boolean }} Upstream */
/** @typedef {{ onPacket: (p: AvPacket) => void, onEnd: (err?: Error) => void }} Reader */

/** The plain-words refusal shown on a tile when a recorder already sends its most videos. */
export const busyError = (count) => new IsapiError(
  'BUSY', `This recorder is already sending ${count} video${count === 1 ? '' : 's'}; close one to watch another.`,
);

/**
 * @param {{ idleMs?: number, briefIdleMs?: number, maxGopBytes?: number, maxPerGroup?: number,
 *   startGapMs?: number, viewerWaitMs?: number, firstFrameWaitMs?: number,
 *   logger?: typeof defaultLogger }} [opts]
 */
export function createLiveHub({
  idleMs = DEFAULT_IDLE_MS, briefIdleMs = BRIEF_IDLE_MS, maxGopBytes = MAX_GOP_BYTES,
  maxPerGroup = Infinity, startGapMs = 0, viewerWaitMs = VIEWER_WAIT_MS,
  firstFrameWaitMs = FIRST_FRAME_WAIT_MS, logger = defaultLogger,
} = {}) {
  const entries = new Map();
  /** group -> { name, slots: Set (holding a place), waiting: entry[], queue: entry[], starting, lastStartAt } */
  const groups = new Map();

  const groupOf = (name) => {
    if (!groups.has(name)) groups.set(name, { name, slots: new Set(), waiting: [], queue: [], starting: false, lastStartAt: -Infinity });
    return groups.get(name);
  };

  const send = (reader, packet) => {
    try { reader.onPacket(packet); } catch (err) { logger.warn(`CP Plus video: a reader failed: ${err.message}`); }
  };

  const keep = (entry, packet) => {
    if (packet.keyframe) { entry.gop = [packet]; entry.gopBytes = packet.dhav.length; return; }
    if (!entry.gop.length) return;
    entry.gopBytes += packet.dhav.length;
    if (entry.gopBytes > maxGopBytes) { entry.gop = []; entry.gopBytes = 0; } else entry.gop.push(packet);
  };

  const without = (list, item) => { const i = list.indexOf(item); if (i >= 0) list.splice(i, 1); };

  const tidy = (group) => {
    if (!group.slots.size && !group.waiting.length && !group.starting && groups.get(group.name) === group) groups.delete(group.name);
  };

  /** Gives a finished stream's place to the next waiting one. */
  const freeSlot = (group, entry) => {
    group.slots.delete(entry);
    while (group.waiting.length && group.slots.size < maxPerGroup) admit(group, group.waiting.shift());
    tidy(group);
  };

  /**
   * When a finished stream is really gone from the recorder: its start settled (a start still on
   * its way is stopped as soon as it lands) and its stop finished. Null when nothing is pending.
   */
  const goneFromRecorder = (entry) => {
    if (entry.opening) return entry.opening.then(() => entry.upstream?.finished);
    return entry.upstream?.finished ?? null;
  };

  /**
   * Ends a stream for everyone and forgets it. Its place in the group is kept until the recorder
   * is done with it, so the recorder never runs more than maxPerGroup streams, even for a moment.
   */
  const finish = (entry, err) => {
    if (entry.ended) return;
    entry.ended = true;
    clearTimeout(entry.idle);
    clearTimeout(entry.deadline);
    entry.started?.();
    if (entries.get(entry.key) === entry) entries.delete(entry.key);
    entry.upstream?.stop();
    for (const reader of entry.readers) reader.onEnd(err);
    entry.readers.clear();
    const group = groups.get(entry.group);
    if (!group) return;
    without(group.waiting, entry);
    without(group.queue, entry);
    if (!group.slots.has(entry)) { tidy(group); return; }
    const gone = goneFromRecorder(entry);
    if (!gone) { freeSlot(group, entry); return; }
    Promise.resolve(gone).catch(() => {}).finally(() => freeSlot(group, entry));
  };

  const onPacketFor = (entry) => (packet) => {
    // Sound (CPAV 0xf0) goes along with the video; other packets (aux data) are not passed on.
    if (!packet.video && !packet.audio) return;
    if (packet.video) entry.started?.();
    keep(entry, packet);
    for (const reader of entry.readers) {
      if (!reader.synced && !packet.keyframe) continue;
      reader.synced = true;
      send(reader, packet);
    }
  };

  /** Opens the upstream; resolves at its first picture, when it ends, or after firstFrameWaitMs. */
  function startUpstream(entry, open) {
    return new Promise((resolve) => {
      const timer = setTimeout(() => done(), firstFrameWaitMs);
      timer.unref?.();
      const done = () => { clearTimeout(timer); entry.started = null; resolve(); };
      entry.started = done;
      const opening = open().then((upstream) => {
        entry.opening = null;
        entry.upstream = upstream;
        if (entry.ended) { upstream.stop(); return; }
        upstream.on('packet', onPacketFor(entry));
        upstream.on('close', (err) => finish(entry, err ?? new Error('The live stream ended.')));
        if (upstream.closed) finish(entry, new Error('The live stream ended.'));
      }, (err) => { entry.opening = null; finish(entry, err); });
      entry.opening = opening;
    });
  }

  /** Starts a group's queued streams one at a time, each a gap after the previous first picture. */
  async function runQueue(group) {
    if (group.starting) return;
    group.starting = true;
    try {
      while (group.queue.length) {
        const wait = group.lastStartAt + startGapMs - Date.now();
        if (wait > 0) await new Promise((r) => setTimeout(r, wait));
        const entry = group.queue.shift();
        if (!entry || entry.ended) continue;
        await startUpstream(entry, entry.open);
        group.lastStartAt = Date.now();
      }
    } finally {
      group.starting = false;
      tidy(group);
    }
  }

  /** Gives a stream a place in its group and queues its start. */
  function admit(group, entry) {
    clearTimeout(entry.deadline);
    group.slots.add(entry);
    group.queue.push(entry);
    runQueue(group);
  }

  /** Stops the longest-idle stream of a group nobody reads, to make room. @returns {boolean} */
  function evictIdle(group) {
    const idle = [...group.slots].filter((e) => !e.ended && !e.readers.size && e.idleSince !== null)
      .sort((a, b) => a.idleSince - b.idleSince)[0];
    if (!idle) return false;
    logger.info(`CP Plus video: stopping an unwatched stream (${idle.key}) to make room.`);
    finish(idle);
    return true;
  }

  /**
   * A viewer waiting for a place is refused after viewerWaitMs, unless a place is about to free
   * (a stopped stream the recorder is still tearing down): then it waits on.
   */
  const armDeadline = (group, entry) => {
    if (entry.deadline) return;
    entry.deadline = setTimeout(() => {
      entry.deadline = null;
      if ([...group.slots].some((e) => e.ended)) { armDeadline(group, entry); return; }
      finish(entry, busyError(group.slots.size));
    }, viewerWaitMs);
    entry.deadline.unref?.();
  };

  return Object.freeze({
    /**
     * Joins (or starts) a stream. The reader gets packets from a keyframe on, then onEnd once.
     * @param {string} key  one per recorder stream
     * @param {() => Promise<Upstream>} open  starts the stream on the recorder
     * @param {Reader} reader
     * @param {{ group?: string, brief?: boolean, lingerMs?: number }} [opts]  group: one per recorder;
     *   brief: a still picture (waits for a place instead of being refused, stops soon after);
     *   lingerMs: how long the stream runs on after its last reader left (a recording played
     *   back: briefly), instead of the usual idle time
     * @returns {() => void} leave
     */
    join(key, open, reader, { group: groupName = key, brief = false, lingerMs } = {}) {
      let entry = entries.get(key);
      const group = groupOf(entry?.group ?? groupName);
      if (!entry) {
        entry = {
          key, group: group.name, open, readers: new Set(), upstream: null, gop: [], gopBytes: 0,
          idle: null, idleSince: null, deadline: null, started: null, opening: null, ended: false, watched: false,
          lingerMs: Number.isFinite(lingerMs) ? Math.max(0, lingerMs) : null,
        };
        entries.set(key, entry);
        if (group.slots.size >= maxPerGroup) evictIdle(group);
        if (group.slots.size < maxPerGroup) admit(group, entry);
        else group.waiting.push(entry);
      }
      if (!brief) entry.watched = true;
      if (!brief && group.waiting.includes(entry)) armDeadline(group, entry);
      clearTimeout(entry.idle);
      entry.idle = null;
      entry.idleSince = null;
      const member = { ...reader, synced: false };
      entry.readers.add(member);
      if (entry.gop.length) {
        member.synced = true;
        entry.gop.forEach((packet) => send(member, packet));
      }
      const joined = entry;
      return () => {
        if (!joined.readers.delete(member) || joined.readers.size || joined.ended) return;
        if (groupOf(joined.group).waiting.includes(joined)) { finish(joined); return; }
        joined.idleSince = Date.now();
        const linger = joined.lingerMs ?? (joined.watched ? idleMs : Math.min(idleMs, briefIdleMs));
        joined.idle = setTimeout(() => finish(joined), linger);
        joined.idle.unref?.();
      };
    },

    /** Streams known now (running, starting, lingering or waiting), for diagnostics and tests. */
    status: () => [...entries.values()].map((e) => Object.freeze({
      key: e.key, group: e.group, readers: e.readers.size, running: Boolean(e.upstream),
      hasPicture: e.gop.length > 0,
      waiting: groups.get(e.group)?.waiting.includes(e) ?? false,
    })),

    /** Stops every stream. */
    stop() {
      for (const entry of [...entries.values()]) finish(entry, new Error('Stopped.'));
    },
  });
}
