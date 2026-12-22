// A CP Plus recording saved from a moment starts at the keyframe at or just before that moment.
//
// A saved minute (11:40:00-11:41:00) once held 11:40:03 onwards: the video can only start on a
// keyframe, and what came before the first one was lost. So the recorder is asked for a few
// seconds more at the start (SAVE_LEAD_SECS), and this passes the packets on from the last
// keyframe at or before the asked moment; everything earlier is dropped. At most one group of
// pictures (keyframe to keyframe) is held while it waits. If the packet times are far from the
// asked moment (another clock), nothing is dropped: a longer video beats an empty one.
import { unpackDate } from './retime.js';

/** Asked of the recorder before the moment to save from: more than one group of pictures (2 s seen). */
export const SAVE_LEAD_SECS = 4;
/** A packet this much earlier than asked (beyond the lead) means its times are not the clock's: trim nothing. */
const TRUST_SECS = 30;
const DATE_AT = 16;
const HEADER_BYTES = 24;

/** The recording time (clock seconds) in a DHAV packet's header; null when it has none. @param {Buffer} dhav */
export function packetTime(dhav) {
  if (!Buffer.isBuffer(dhav) || dhav.length < HEADER_BYTES) return null;
  const secs = unpackDate(dhav.readUInt32LE(DATE_AT));
  return Number.isFinite(secs) ? secs : null;
}

/**
 * @param {number} start  the moment asked for (clock seconds)
 * @returns {(packet: { video: boolean, keyframe: boolean, dhav: Buffer }) => object[]}
 *   takes each packet in order and returns those to send now (none while it waits)
 */
export function createStartTrim(start) {
  let open = false;
  let held = []; // from the last keyframe before `start`
  return (packet) => {
    if (open) return [packet];
    const time = packetTime(packet.dhav);
    const untrusted = time !== null && time < start - SAVE_LEAD_SECS - TRUST_SECS;
    if (untrusted || (time !== null && time >= start)) {
      open = true;
      const out = [...held, packet];
      held = [];
      return out;
    }
    if (packet.video && packet.keyframe) held = [packet];
    else if (held.length) held.push(packet);
    return [];
  };
}
