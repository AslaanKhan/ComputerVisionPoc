// Recorded video the server has just taken from a recorder, kept in files for a short while, so playing
// a moment again, skipping back or a second viewer does not ask the recorder again.
//
// One pull is one stretch of one camera, taken in parts by parts.js and written as it comes, with the
// place of every keyframe. Readers follow it while it grows; it only runs a little ahead of the
// furthest one, and stops soon after the last one left. A pull nobody reads is deleted keepMs after its
// last use, sooner when all of them together pass maxBytes, and at every start of the app.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { IsapiError } from '../isapi/client.js';
import { NOTHING_RECORDED, takeParts } from './parts.js';
import { logger as defaultLogger } from '../logger.js';

export const KEEP_MS = 15 * 60_000;
export const MAX_BYTES = 4 * 1024 ** 3;
const SWEEP_MS = 30_000;
/** The recorder is asked for more when less than LOW is left ahead of the furthest reader. */
const AHEAD_LOW_SECS = 90;
const AHEAD_HIGH_SECS = 180;
/** A pull goes on this long after its last reader left (a player that reconnects). */
const LINGER_MS = 4_000;
/** A moment this soon after what a running pull has is waited for, not asked for anew. */
const JOIN_SECS = 45;
const READ_BYTES = 256 * 1024;
const FIRST_WAIT_MS = 30_000;
const FILE_SUFFIX = '.kept';

export async function createKeptStore({
  dir, keepMs = KEEP_MS, maxBytes = MAX_BYTES, now = Date.now, logger = defaultLogger, timers = globalThis,
  lingerMs = LINGER_MS, take = takeParts,
}) {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  // What an earlier run left behind (only this store's own files).
  await Promise.all((await fs.readdir(dir)).filter((f) => f.endsWith(FILE_SUFFIX)).map((f) => fs.rm(path.join(dir, f), { force: true })));
  /** @type {Set<Pull>} */
  const pulls = new Set();
  const total = () => [...pulls].reduce((n, p) => n + p.size, 0);

  /** Wakes everyone waiting for this pull to change. */
  function changed(pull) {
    const waiting = pull.waiting;
    pull.waiting = [];
    waiting.forEach((go) => go());
  }
  const change = (pull) => new Promise((resolve) => { pull.waiting.push(resolve); });

  const furthest = (pull) => Math.max(pull.from, ...[...pull.readers].map((r) => r.secs));
  function pace(pull) {
    if (!pull.taking || pull.taken === null) return;
    const ahead = pull.taken - furthest(pull);
    if (ahead > AHEAD_HIGH_SECS) pull.taking.pause();
    else if (ahead < AHEAD_LOW_SECS) pull.taking.resume();
  }

  function endPull(pull, err) {
    if (pull.isEnded) return;
    pull.taking?.stop();
    // What is still being written counts: readers are told once it is there.
    pull.writing = pull.writing.then(() => { pull.isEnded = true; pull.error = err ?? null; pull.taking = null; changed(pull); });
  }

  async function removePull(pull) {
    if (!pulls.delete(pull)) return;
    endPull(pull);
    await pull.writing;
    await pull.file?.close().catch(() => undefined);
    await fs.rm(pull.path, { force: true }).catch((err) => logger.warn(`Kept recordings: a file could not be deleted (${err.code ?? err.message}).`));
  }

  /** Deletes what is too old, then the longest unused until all fits. @param {number} [room] bytes to leave free */
  async function sweep(room = 0) {
    const idle = [...pulls].filter((p) => !p.readers.size).sort((a, b) => a.usedAt - b.usedAt);
    const old = idle.filter((p) => now() - p.usedAt >= keepMs);
    await Promise.all(old.map(removePull));
    for (const pull of idle) {
      if (total() + room <= maxBytes) return;
      await removePull(pull);
    }
  }

  async function startPull({ key, origin, from, to }) {
    // One pull at a time per camera has a use for the recorder: one nobody reads any more makes way.
    [...pulls].filter((p) => p.key === key && !p.readers.size).forEach((p) => endPull(p));
    const name = path.join(dir, `${randomBytes(8).toString('hex')}${FILE_SUFFIX}`);
    const pull = {
      key, from, to, path: name, file: null, size: 0, taken: null, marks: [], isEnded: false, error: null, taking: null,
      readers: new Set(), waiting: [], usedAt: now(), writing: Promise.resolve(), lingering: null,
    };
    pulls.add(pull);
    pull.writing = fs.open(name, 'wx+', 0o600).then((file) => { pull.file = file; }, (err) => {
      logger.error(`Kept recordings: ${err.code ?? err.message}.`);
      endPull(pull, new IsapiError('HTTP_ERROR', 'The server has no room to play this recording now. Try again in a moment.'));
    });
    const write = async ({ secs, data }) => {
      if (pull.isEnded || !pull.file) return;
      await pull.file.write(data, 0, data.length, pull.size);
      pull.marks.push({ offset: pull.size, secs });
      pull.size += data.length;
      changed(pull);
      if (pull.size > maxBytes / 4) endPull(pull); // the player goes on with a new pull
    };
    pull.taking = take({
      origin, from, to,
      onGroup: (group) => {
        // Judged as it comes, before it is written: a fast recorder is ahead of the disk.
        pull.taken = group.secs;
        queueMicrotask(() => pace(pull));
        pull.writing = pull.writing.then(() => write(group)).catch((err) => {
          logger.error(`Kept recordings: writing failed (${err.code ?? err.message}).`);
          endPull(pull);
        });
      },
      onEnd: (err) => endPull(pull, err),
    });
    return pull;
  }

  /** A pull that has `secs`, or soon will. */
  function pullWith(key, secs) {
    const usable = [...pulls].filter((p) => {
      if (p.key !== key || (p.isEnded && !p.marks.length)) return false;
      const start = p.marks[0]?.secs ?? p.from;
      const end = p.marks.at(-1)?.secs ?? p.from;
      if (secs < start - 1) return false;
      // The last group of an ended pull is no place to go on from: a new one starts there.
      return (p.isEnded ? secs < end : secs <= end) || (!p.isEnded && Boolean(p.taking) && secs <= end + JOIN_SECS && secs < p.to);
    });
    return usable.sort((a, b) => (b.marks.at(-1)?.secs ?? b.from) - (a.marks.at(-1)?.secs ?? a.from))[0] ?? null;
  }

  function join(pull, secs) {
    const reader = { secs };
    timers.clearTimeout(pull.lingering);
    pull.readers.add(reader);
    pull.usedAt = now();
    return {
      reader,
      leave() {
        if (!pull.readers.delete(reader)) return;
        pull.usedAt = now();
        if (!pull.readers.size && pull.taking) {
          pull.lingering = timers.setTimeout(() => { if (!pull.readers.size) endPull(pull); }, lingerMs);
          pull.lingering?.unref?.();
        }
      },
    };
  }

  /** The keyframe to start from: the last one at or before `secs`, or (isStrict) the first one from it. */
  function startMark(pull, secs, isStrict) {
    if (isStrict) return pull.marks.find((m) => m.secs >= secs) ?? null;
    const before = pull.marks.findLast((m) => m.secs <= secs);
    return before ?? pull.marks[0] ?? null;
  }

  const timer = timers.setInterval(() => { sweep().catch(() => undefined); }, SWEEP_MS);
  timer?.unref?.();

  return Object.freeze({
    /**
     * A camera's recording from a keyframe near `from` on, taken from the recorder where it is not here.
     * @param {{ key: string, origin: () => import('./parts.js').Origin, from: number, to: number,
     *   until?: number|null, isStrict?: boolean, leadSecs?: number, signal: AbortSignal }} ask
     *   to: how far a new pull may go; until: this viewer sees nothing from there on; isStrict: nor
     *   anything before `from`; leadSecs: how much earlier the recorder is asked, so a keyframe before
     *   `from` is there
     * @returns {Promise<{ start: number, chunks: AsyncGenerator<Buffer>, leave: () => void }>} start: the first picture's time
     */
    async read({ key, origin, from, to, until = null, isStrict = false, leadSecs = 0, signal }) {
      let pull = pullWith(key, from);
      if (!pull) {
        await sweep(maxBytes / 8);
        pull = pullWith(key, from) ?? await startPull({ key, origin: origin(), from: from - leadSecs, to });
      }
      const { reader, leave } = join(pull, from);
      const giveUpAt = now() + FIRST_WAIT_MS;
      const wake = () => changed(pull);
      signal.addEventListener('abort', wake);
      const tick = timers.setInterval(wake, 1000); // for the time limit alone
      let mark = null;
      try {
        // Until the moment itself is here, a later keyframe may still be the right one to start from.
        while (!signal.aborted) {
          const has = pull.marks.at(-1)?.secs ?? -Infinity;
          if (has >= from || pull.isEnded) { mark = startMark(pull, from, isStrict); break; }
          if (now() > giveUpAt) throw new IsapiError('TIMEOUT', pull.error?.message);
          await change(pull);
        }
        if (!mark || (until !== null && mark.secs >= until)) {
          throw signal.aborted ? new IsapiError('CANCELLED') : pull.error ?? new IsapiError('NOT_FOUND', NOTHING_RECORDED);
        }
      } catch (err) {
        leave();
        throw err;
      } finally {
        signal.removeEventListener('abort', wake);
        timers.clearInterval(tick);
      }

      async function* chunks() {
        let offset = mark.offset;
        let seen = pull.marks.indexOf(mark);
        signal.addEventListener('abort', wake);
        try {
          while (!signal.aborted) {
            const stopAt = until === null ? undefined : pull.marks.find((m) => m.secs >= until)?.offset;
            const end = Math.min(pull.size, stopAt ?? Infinity);
            if (offset >= end) {
              if (stopAt !== undefined || pull.isEnded) return;
              await change(pull);
              continue;
            }
            const buffer = Buffer.allocUnsafe(Math.min(READ_BYTES, end - offset));
            const { bytesRead } = await pull.file.read(buffer, 0, buffer.length, offset);
            if (!bytesRead) return;
            offset += bytesRead;
            while (seen + 1 < pull.marks.length && pull.marks[seen + 1].offset <= offset) seen += 1;
            reader.secs = pull.marks[seen].secs;
            pull.usedAt = now();
            pace(pull);
            yield buffer.subarray(0, bytesRead);
          }
        } finally {
          signal.removeEventListener('abort', wake);
          leave();
        }
      }
      return { start: mark.secs, chunks: chunks(), leave };
    },

    /** Forgets what is kept of a recorder (removed, or its login changed). @param {(key: string) => boolean} isIts */
    async forget(isIts) { await Promise.all([...pulls].filter((p) => isIts(p.key)).map(removePull)); },

    sweep,
    /** For the status page and tests. */
    usage: () => ({ bytes: total(), pulls: pulls.size, running: [...pulls].filter((p) => p.taking).length }),

    async stop() {
      timers.clearInterval(timer);
      await Promise.all([...pulls].map(removePull));
    },
  });
}

/**
 * @typedef {{ key: string, from: number, to: number, path: string, file: import('node:fs/promises').FileHandle|null,
 *   size: number, taken: number|null, marks: { offset: number, secs: number }[], isEnded: boolean, error: Error|null }} Pull
 */
