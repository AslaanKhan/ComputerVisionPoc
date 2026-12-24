// The same for a CP Plus recording: its packets (DHAV) say which are keyframes and carry the recorder's
// own clock, so a group's id is its time.
import { packetTime } from '../cpplus/start-trim.js';

const COUNTER_AT = 20;

/**
 * @returns {{ feed: (packet: { dhav: Buffer, video?: boolean, keyframe?: boolean }) => { id: number, data: Buffer }[],
 *   rest: () => { id: number, data: Buffer }|null }}  id: clock seconds of the group's keyframe
 */
export function createDhavSplitter() {
  let id = null;
  let packets = [];
  let second = null; // { date, counter }: the first packet seen of the current second

  /** The packet's time, with its share of the second from the millisecond counter. */
  function timeOf(dhav) {
    const date = packetTime(dhav);
    if (date === null) return null;
    const counter = dhav.readUInt16LE(COUNTER_AT);
    if (second?.date !== date) second = { date, counter };
    return date + Math.min(0.999, ((counter - second.counter) & 0xffff) / 1000);
  }

  return {
    feed({ dhav, video = false, keyframe = false }) {
      const time = timeOf(dhav);
      if (time === null) return [];
      const isStart = video && keyframe;
      if (!isStart) { if (id !== null) packets.push(dhav); return []; }
      const done = id === null ? [] : [{ id, data: Buffer.concat(packets) }];
      id = time;
      packets = [dhav];
      return done;
    },
    rest: () => (id === null ? null : { id, data: Buffer.concat(packets) }),
  };
}
