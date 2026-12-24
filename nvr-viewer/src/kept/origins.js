// Where kept recordings come from: how each kind of recorder is asked for one part (parts.js).
import { compactClock } from '../recordings/clock.js';
import { IsapiError } from '../isapi/client.js';
import { CLOCK_HZ, createPsSplitter, ticksBetween } from './ps-scan.js';
import { createDhavSplitter } from './dhav-split.js';

/** The gateway keeps the answer open after the recorder's last byte: this long without one is the end. */
const QUIET_END_MS = 1_200;
/** How long the first byte may take (a camera that is off never sends one). */
const FIRST_BYTE_MS = 15_000;
/** A recorder's clock is believed when it puts a part's start within this of what was asked. */
const EARLY_SECS = 2;
const LATE_SECS = 130;
export const NOT_SENT = "The recorder didn't send this recording. Try another moment, or try again in a minute.";

/**
 * What a Hikvision's video clock means. The clock runs on from file to file and is the same for all of
 * a recorder's cameras (seen on the real one), but it starts anywhere. A recording starts at the first
 * keyframe at or after the moment asked, so the smallest difference seen between the clock and the
 * moments asked is closest to the truth: the more is played, the better every camera's times are.
 */
export function createClockBook() {
  let zero = null; // { id, at }: the clock `id`, in ticks, was clock second `at`
  const from = (base, id) => base.at + ticksBetween(base.id, id) / CLOCK_HZ;
  const isBelieved = (secs, asked) => secs >= asked - EARLY_SECS && secs <= asked + LATE_SECS;
  return Object.freeze({
    /** Times for one recording taken in parts: they only ever move with the clock, so its parts join up. */
    forRecording() {
      let base = null;
      return (id, asked, isFirst) => {
        if (base && (!isFirst || isBelieved(from(base, id), asked))) return from(base, id);
        const known = zero ? from(zero, id) : NaN;
        // A clock that disagrees was set anew (the recorder restarted); one that says "before what was
        // asked" is a little ahead of the truth.
        if (!isBelieved(known, asked) || known < asked) zero = { id, at: asked };
        base = zero;
        return from(base, id);
      };
    },
  });
}

/**
 * A Hikvision recorder at another site, through the ISUP gateway.
 * @param {{ urlFor: (from: string, to: string) => string, clocks: ReturnType<typeof createClockBook>,
 *   fetchImpl?: typeof fetch, quietMs?: number, firstByteMs?: number }} deps
 * @returns {import('./parts.js').Origin}
 */
export function gatewayOrigin({ urlFor, clocks, fetchImpl = fetch, quietMs = QUIET_END_MS, firstByteMs = FIRST_BYTE_MS }) {
  function request({ start, end }, { onInput, onEnd }) {
    const stop = new AbortController();
    let isOver = false;
    let hasData = false;
    let timer = null;
    const over = (err) => {
      if (isOver) return;
      isOver = true;
      clearTimeout(timer);
      stop.abort();
      onEnd(err);
    };
    const wait = (ms) => {
      clearTimeout(timer);
      timer = setTimeout(() => over(hasData ? undefined : new IsapiError('TIMEOUT', NOT_SENT)), ms);
    };
    async function run() {
      wait(firstByteMs);
      const res = await fetchImpl(urlFor(compactClock(start), compactClock(end)), { signal: stop.signal });
      if (!res.ok || !res.body) {
        res.body?.cancel().catch(() => undefined);
        throw new IsapiError('UNREACHABLE', NOT_SENT);
      }
      for await (const chunk of res.body) {
        if (isOver) return;
        hasData = true;
        wait(quietMs);
        onInput(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength));
      }
    }
    run().then(() => over(), (err) => over(err instanceof IsapiError ? err : new IsapiError('UNREACHABLE', NOT_SENT)));
    return () => { isOver = true; clearTimeout(timer); stop.abort(); };
  }
  return Object.freeze({ request, splitter: createPsSplitter, timeOf: clocks.forRecording() });
}

/**
 * A CP Plus recorder: its download, whose packets carry the recorder's own time.
 * @param {{ download: (part: { start: number, end: number },
 *   reader: { onPacket: (packet: object) => void, onEnd: (err?: Error) => void }) => () => void }} deps
 * @returns {import('./parts.js').Origin}
 */
export const downloadOrigin = ({ download }) => Object.freeze({
  request: (part, { onInput, onEnd }) => download(part, { onPacket: onInput, onEnd }),
  splitter: createDhavSplitter,
  timeOf: (id) => id,
});
