import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createAvDemuxer, createSubChannelParser, MAX_AV_PACKET_BYTES, parseAvPacket,
} from '../src/cpplus/cpav.js';
import { buildF4 } from '../src/cpplus/f4.js';
import { bcFrame, bcPieces, cpavPacket } from './helpers/cpplus-mock.js';

// Synthetic HEVC Annex-B: VPS, SPS, PPS and an IDR slice header (no real video in the repo).
const IDR = Buffer.from('0000000140010c01' + '0000000142010101' + '00000001440100' + '000000012601af', 'hex');

test('parseAvPacket reads the header, extensions and payload of a CPAV packet', () => {
  const info = parseAvPacket(cpavPacket({ frameNo: 7, ms: 1234, data: IDR, ext: Buffer.from([0x81, 0, 0x0c, 15, 0x80, 0, 240, 136]) }));
  assert.equal(info.type, 0xfd);
  assert.equal(info.frameNo, 7);
  assert.equal(info.ms, 1234);
  assert.deepEqual(info.ext, { codec: 'hevc', fps: 15, width: 1920, height: 1088 });
  assert.equal(info.dataEnd - info.dataStart, IDR.length);
});

test('parseAvPacket: incomplete is null, bad magic / length / trailer are invalid', () => {
  const pkt = cpavPacket({ data: IDR });
  assert.equal(parseAvPacket(pkt.subarray(0, 30)), null);
  assert.equal(parseAvPacket(Buffer.alloc(40)), 'invalid');
  const huge = Buffer.from(pkt); huge.writeUInt32LE(MAX_AV_PACKET_BYTES + 1, 12);
  assert.equal(parseAvPacket(huge), 'invalid', 'an absurd length is not waited for');
  const tiny = Buffer.from(pkt); tiny.writeUInt32LE(20, 12);
  assert.equal(parseAvPacket(tiny), 'invalid');
  const badTrailer = Buffer.from(pkt); badTrailer.write('xxxx', pkt.length - 8, 'latin1');
  assert.equal(parseAvPacket(badTrailer), 'invalid');
  assert.notEqual(parseAvPacket(cpavPacket({ magic: 'DHAV', data: IDR })), 'invalid', 'plain DHAV is accepted too');
});

test('demuxer rewrites packets as DHAV and exposes the Annex-B payload', () => {
  const [pkt] = createAvDemuxer().push(cpavPacket({ data: IDR }));
  assert.equal(pkt.dhav.toString('latin1', 0, 4), 'DHAV');
  assert.equal(pkt.dhav.toString('latin1', pkt.dhav.length - 8, pkt.dhav.length - 4), 'dhav');
  assert.ok(pkt.data.equals(IDR));
  assert.ok(pkt.keyframe && pkt.video);
  assert.equal(pkt.codec, 'hevc');
});

test('a big packet cut into 32 KB transport pieces comes out whole, at any chunk size', () => {
  // Arrange: an I-frame of ~100 KB, then two P-frames, cut like the recorder does
  const big = cpavPacket({ data: Buffer.concat([IDR, Buffer.alloc(100_000, 7)]) });
  const p1 = cpavPacket({ type: 0xfc, frameNo: 2, data: Buffer.alloc(500, 1) });
  const p2 = cpavPacket({ type: 0xfc, frameNo: 3, data: Buffer.alloc(700, 2) });
  const wire = bcPieces(Buffer.concat([big, p1, p2]));
  for (const chunk of [97, 1000, 32800, wire.length]) {
    const packets = [];
    const parser = createSubChannelParser({ onPacket: (p) => packets.push(p) });
    // Act
    for (let i = 0; i < wire.length; i += chunk) parser.push(wire.subarray(i, i + chunk));
    // Assert
    assert.deepEqual(packets.map((p) => p.frameNo), [1, 2, 3], `chunk ${chunk}`);
    assert.equal(packets[0].data.length, IDR.length + 100_000);
  }
});

test('several packets in one transport frame are all returned', () => {
  const packets = createAvDemuxer().push(Buffer.concat([1, 2, 3, 4].map((frameNo) => cpavPacket({ type: 0xfc, frameNo }))));
  assert.deepEqual(packets.map((p) => p.frameNo), [1, 2, 3, 4]);
});

test('garbage before, between and inside packets is skipped and the stream resynchronises', () => {
  // Arrange
  const demux = createAvDemuxer();
  const broken = cpavPacket({ frameNo: 2, data: Buffer.alloc(50) });
  broken.write('zzzz', broken.length - 8, 'latin1'); // trailer mismatch: not a packet
  // Act
  const out = [
    ...demux.push(Buffer.from('junk-CP')),
    ...demux.push(Buffer.concat([Buffer.from('AV-more-junk'), cpavPacket({ frameNo: 1 })])),
    ...demux.push(Buffer.concat([broken, Buffer.from('xx'), cpavPacket({ frameNo: 3 })])),
  ];
  // Assert
  assert.deepEqual(out.map((p) => p.frameNo), [1, 3]);
  assert.ok(demux.skippedBytes() > 0);
});

test('a magic split across two pushes is not lost', () => {
  const demux = createAvDemuxer();
  const pkt = cpavPacket({ frameNo: 9 });
  assert.equal(demux.push(Buffer.concat([Buffer.from('garbage'), pkt.subarray(0, 2)])).length, 0);
  assert.deepEqual(demux.push(pkt.subarray(2)).map((p) => p.frameNo), [9]);
});

test('the media-connection parser passes f4 replies on and ignores keepalive answers', () => {
  const f4s = [];
  const packets = [];
  const parser = createSubChannelParser({ onF4: (f) => f4s.push(f), onPacket: (p) => packets.push(p) });
  const b1 = Buffer.alloc(32); b1[0] = 0xb1;
  parser.push(Buffer.concat([buildF4({ Method: 'GetParameterNamesResponse', FaultCode: 'OK' }), b1, bcFrame(cpavPacket())]));
  assert.equal(f4s[0].FaultCode, 'OK');
  assert.equal(packets.length, 1);
});

test('the media-connection parser throws when the framing is lost', () => {
  const parser = createSubChannelParser();
  const bogus = Buffer.alloc(32); bogus[0] = 0xbc; bogus.writeUInt32LE(50 * 1024 * 1024, 4);
  assert.throws(() => parser.push(bogus), /framing/);
});
