// One recorded video file: the init segment, room for an index, then fragments as they arrive.
// Writes are queued so they land in order; `close()` writes the index (see fmp4.js) so the finished
// file plays and seeks in a browser. A file left unfinished by a crash plays too, and is indexed
// again with `repairSegment` the next time the lab server starts.
import { open } from 'node:fs/promises';
import { createIndexer, freeBox, indexBytes, readBoxes, readFragment, readInit, RESERVED_BYTES } from './fmp4.js';

const SCAN_CHUNK = 64 * 1024;

/**
 * @param {string} file the path to create (must not exist)
 * @param {Buffer} init the init segment (ftyp + moov)
 * @returns {Promise<{ append: (buf: Buffer) => void, close: () => Promise<{ bytes: number, durationMs: number }>, readonly bytes: number, readonly durationMs: number }>}
 */
export async function openSegment(file, init) {
  const info = readInit(init);
  if (!info) throw new Error('The video did not start with a usable init segment');
  const handle = await open(file, 'wx');
  const indexAt = init.length;
  const indexer = createIndexer();
  let position = 0;
  let queue = Promise.resolve();
  let failure = null;

  const write = (buf) => {
    const at = position;
    position += buf.length;
    queue = queue.then(() => handle.write(buf, 0, buf.length, at)).catch((err) => { failure ??= err; });
  };

  // A fragment's size is known once the next one starts (or the file ends).
  let pending = null;
  const finishPending = (end) => {
    if (pending) indexer.add({ ...pending, size: end - pending.offset });
    pending = null;
  };

  /** Writes a message from the stream and notes where each fragment in it starts. */
  function append(buf) {
    if (failure) throw failure;
    const at = position;
    write(buf);
    for (const box of readBoxes(buf)) {
      const frag = box.type === 'moof' ? readFragment(buf, box) : null;
      if (!frag) continue;
      finishPending(at + box.start);
      pending = { offset: at + box.start, ...frag };
    }
  }

  write(init);
  write(freeBox(RESERVED_BYTES));

  async function close() {
    finishPending(position);
    await queue;
    try {
      if (failure) throw failure;
      const groups = indexer.groups();
      if (groups.length) {
        const bytes = indexBytes(groups, { timescale: info.timescale, at: indexAt });
        await handle.write(bytes, 0, bytes.length, indexAt);
      }
    } finally {
      await handle.close();
    }
    return { bytes: position, durationMs: Math.round((indexer.duration * 1000) / info.timescale) };
  }

  return {
    append,
    close,
    info,
    get bytes() { return position; },
    get durationMs() { return Math.round((indexer.duration * 1000) / info.timescale); },
  };
}

async function readAt(handle, at, length) {
  const buf = Buffer.alloc(length);
  const { bytesRead } = await handle.read(buf, 0, length, at);
  return buf.subarray(0, bytesRead);
}

/** Box headers of a whole file, read a few bytes at a time: { type, start, size }. */
async function scanBoxes(handle, fileSize) {
  const boxes = [];
  let at = 0;
  while (at + 8 <= fileSize) {
    const head = await readAt(handle, at, 16);
    let size = head.readUInt32BE(0);
    if (size === 1) size = Number(head.readBigUInt64BE(8));
    if (size < 8 || at + size > fileSize) break; // the cut-off end of a crashed recording
    boxes.push({ type: head.toString('latin1', 4, 8), start: at, size });
    at += size;
  }
  return boxes;
}

/**
 * Writes the index of a file that was not closed properly (the lab server stopped while recording).
 * @returns {Promise<{ bytes: number, durationMs: number } | null>} null when the file is not a recording this lab made
 */
export async function repairSegment(file) {
  const handle = await open(file, 'r+');
  try {
    const { size } = await handle.stat();
    const boxes = await scanBoxes(handle, size);
    const moovAt = boxes.findIndex((b) => b.type === 'moov');
    const room = boxes[moovAt + 1];
    if (moovAt < 0 || !room || room.size !== RESERVED_BYTES || !['free', 'sidx'].includes(room.type)) return null;
    const info = readInit(await readAt(handle, 0, room.start));
    if (!info) return null;
    // Only fragments whose data made it to disk; a cut-off end is dropped from the file.
    const whole = boxes.filter((b, i) => b.type === 'moof' && b.size <= SCAN_CHUNK && boxes[i + 1]?.type === 'mdat');
    const end = whole.length ? boxes[boxes.indexOf(whole.at(-1)) + 1].start + boxes[boxes.indexOf(whole.at(-1)) + 1].size : room.start + room.size;
    if (end < size) await handle.truncate(end);
    const indexer = createIndexer();
    const fragments = await Promise.all(whole.map(async (m) => ({ m, frag: readFragment(await readAt(handle, m.start, m.size), { type: 'moof', start: 0, size: m.size }) })));
    const valid = fragments.filter((f) => f.frag);
    valid.forEach(({ m, frag }, i) => {
      indexer.add({ offset: m.start, size: (valid[i + 1]?.m.start ?? end) - m.start, ...frag });
    });
    const groups = indexer.groups();
    if (groups.length) await handle.write(indexBytes(groups, { timescale: info.timescale, at: room.start }), 0, RESERVED_BYTES, room.start);
    return { bytes: Math.min(size, end), durationMs: Math.round((indexer.duration * 1000) / info.timescale) };
  } finally {
    await handle.close();
  }
}
