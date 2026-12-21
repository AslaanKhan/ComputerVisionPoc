// Unit tests for cpav.mjs (no device, no capture needed). Run: node test_cpav.mjs
import assert from "node:assert/strict";
import { splitTransportFrames, parseAvPacket, createAvDemuxer, annexBNalUnits, hevcNalType } from "./cpav.mjs";

function avPacket({ magic = "CPAV", type = 0xfd, frameNo = 7, data, ext = Buffer.from([0x81, 0, 0x0c, 15, 0x80, 0, 240, 136]) }) {
  const total = 24 + ext.length + data.length + 8;
  const h = Buffer.alloc(24);
  h.write(magic, 0, "latin1"); h[4] = type; h.writeUInt32LE(frameNo, 8); h.writeUInt32LE(total, 12); h[22] = ext.length;
  const t = Buffer.alloc(8); t.write(magic.toLowerCase(), 0, "latin1"); t.writeUInt32LE(total, 4);
  return Buffer.concat([h, ext, data, t]);
}
const bc = (payload) => { const h = Buffer.alloc(32); h[0] = 0xbc; h.writeUInt32LE(payload.length, 4); return Buffer.concat([h, payload]); };
const es = Buffer.from("0000000140010c01" + "0000000142010101" + "00000001440100" + "000000012601af", "hex");

// parse one packet
const pkt = parseAvPacket(avPacket({ data: es }));
assert.equal(pkt.magic, "CPAV"); assert.equal(pkt.type, 0xfd); assert.equal(pkt.frameNo, 7);
assert.equal(pkt.trailerOk, true);
assert.deepEqual(pkt.ext, { codec: "hevc", fps: 15, width: 1920, height: 1088 });
assert.deepEqual(annexBNalUnits(pkt.data).map(hevcNalType), [32, 33, 34, 19]);

// DHAV magic also accepted; incomplete returns null; bad magic throws
assert.equal(parseAvPacket(avPacket({ magic: "DHAV", data: es })).magic, "DHAV");
assert.equal(parseAvPacket(avPacket({ data: es }).subarray(0, 30)), null);
assert.throws(() => parseAvPacket(Buffer.alloc(40)));

// a packet split across two bc frames, plus partial transport frame left over
const big = avPacket({ data: Buffer.concat([es, Buffer.alloc(5000, 7)]) });
const stream = Buffer.concat([bc(big.subarray(0, 3000)), bc(big.subarray(3000)), bc(Buffer.alloc(10)).subarray(0, 20)]);
const { frames, rest } = splitTransportFrames(stream);
assert.equal(frames.length, 2); assert.equal(rest.length, 20);
const demux = createAvDemuxer();
assert.equal(demux.push(frames[0].payload).length, 0);
const out = demux.push(frames[1].payload);
assert.equal(out.length, 1); assert.equal(out[0].total, big.length);

// resync over junk before a packet
const d2 = createAvDemuxer();
assert.equal(d2.push(Buffer.concat([Buffer.from("junkjunk"), avPacket({ type: 0xfc, data: es })])).length, 1);
process.stdout.write("cpav tests OK\n");
