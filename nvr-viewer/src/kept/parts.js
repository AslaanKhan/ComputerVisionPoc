// A recording taken from a recorder in parts, one after another, each as fast as the recorder sends it
// (seen on the real ones, 24 Dec 2026: Hikvision over ISUP about 25 times real time, CP Plus about 70).
// In parts, because a Hikvision stops by itself when it is held back for long, and a CP Plus sends one
// file at a time. A part ends in the middle of a group of pictures; the next one is asked from that
// group's start and takes over there, so nothing is lost or repeated.
import { IsapiError } from '../isapi/client.js';

/** How much is asked for at a time. The first part is short, so little is wasted on a quick look. */
export const FIRST_PART_SECS = 60;
export const PART_SECS = 120;
/** Where the file after this one is looked for, past the start of the last group of pictures. */
const HOP_SECS = 2;

export const NOTHING_RECORDED = 'Nothing was recorded on this camera from that moment.';

/**
 * @typedef {{ id: number, data: Buffer }} Group  a group of pictures; id: its clock, in the recorder's own way
 * @typedef {{ feed: (input: unknown) => Group[], rest: () => Group|null }} Splitter
 * @typedef {{ request: (part: { start: number, end: number }, reader: { onInput: (input: unknown) => void,
 *     onEnd: (err?: Error) => void }) => () => void,
 *   splitter: () => Splitter,
 *   timeOf: (id: number, asked: number, isFirst: boolean) => number }} Origin
 *   request: one part from the recorder (its answer stops it); timeOf: a group's clock seconds, given
 *   what the part was asked from
 */

/**
 * @param {{ origin: Origin, from: number, to: number,
 *   onGroup: (group: { secs: number, data: Buffer }) => void, onEnd: (err?: Error) => void }} opts
 * @returns {{ pause: () => void, resume: () => void, stop: () => void }}
 *   pause: no further part is asked for until resume (the one under way comes in whole)
 */
export function takeParts({ origin, from, to, onGroup, onEnd }) {
  let leave = () => undefined;
  let isOver = false;
  let isPaused = false;
  let held = null; // the next part, waiting for resume
  let reached = null; // the time of the last group passed on
  let open = null; // { secs, data }: the group the last part ended in

  const end = (err) => {
    if (isOver) return;
    isOver = true;
    onEnd(err);
  };
  const pass = (group) => { reached = group.secs; onGroup(group); };

  /** The recording is over: its last, unfinished group is all there is of it. */
  function finish(err) {
    if (open) pass(open);
    open = null;
    end(reached === null ? err ?? new IsapiError('NOT_FOUND', NOTHING_RECORDED) : undefined);
  }

  function next(start, isHop = false) {
    if (isOver) return;
    if (isPaused) { held = () => next(start, isHop); return; }
    const splitter = origin.splitter();
    const joinAt = open?.secs ?? null;
    let isNew = false;
    let isFirst = true;
    const timed = (group) => {
      const secs = origin.timeOf(group.id, start, isFirst);
      isFirst = false;
      return { secs, data: group.data };
    };
    /** Whether a group is one we have not got yet (the open group itself is taken again, whole). */
    const isWanted = ({ secs }) => (joinAt === null || isHop ? reached === null || secs > reached : secs > joinAt - 0.02);

    leave = origin.request({ start, end: Math.min(to, start + (reached === null ? FIRST_PART_SECS : PART_SECS)) }, {
      onInput(input) {
        if (isOver) return;
        for (const group of splitter.feed(input).map(timed)) {
          if (!isWanted(group)) continue;
          if (open && isHop) pass(open);
          open = null;
          isNew = true;
          pass(group);
        }
      },
      onEnd(err) {
        if (isOver) return;
        const last = splitter.rest();
        const rest = last && timed(last);
        const isLonger = rest && isWanted(rest) && (!open || rest.secs > open.secs + 0.02 || rest.data.length > open.data.length);
        if (isLonger) {
          if (open && isHop) pass(open);
          open = rest;
          isNew = true;
        }
        if (!open || open.secs >= to - 1) { finish(err); return; }
        if (isNew) { next(Math.floor(open.secs)); return; }
        // Nothing more in this file: once, the one that may follow straight after it.
        if (!isHop && !err) next(Math.ceil(open.secs + HOP_SECS), true); else finish(err);
      },
    });
  }
  next(from);

  return {
    pause() { isPaused = true; },
    resume() { isPaused = false; const go = held; held = null; go?.(); },
    stop() { isOver = true; held = null; leave(); },
  };
}
