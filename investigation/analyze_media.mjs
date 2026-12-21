// Offline analysis of a captured media sub-connection (.bin from mitm/relay.mjs).
// Usage: node analyze_media.mjs <connN-n2c.bin> [outFile.h265] [seconds]
// Prints transport/packet statistics, codec and resolution, and writes the first N seconds of
// the video elementary stream (Annex-B) so it can be checked with ffprobe or played.
import fs from "node:fs";
import { splitTransportFrames, createAvDemuxer, annexBNalUnits, hevcNalType, h264NalType } from "./cpav.mjs";

const [inFile, outFile, secondsArg] = process.argv.slice(2);
const seconds = Number(secondsArg || 5);
const buf = fs.readFileSync(inFile);
const { frames, rest } = splitTransportFrames(buf);

const cmdCounts = {};
frames.forEach((f) => { const k = f.cmd.toString(16); cmdCounts[k] = (cmdCounts[k] || 0) + 1; });
const demux = createAvDemuxer();
const packets = frames.filter((f) => f.cmd === 0xbc).flatMap((f) => demux.push(f.payload));

const typeCounts = {};
let trailerBad = 0;
packets.forEach((p) => { const k = p.type.toString(16); typeCounts[k] = (typeCounts[k] || 0) + 1; if (!p.trailerOk) trailerBad++; });
const firstI = packets.find((p) => p.type === 0xfd);
const codec = firstI?.ext.codec;
const nalType = codec === "h264" ? h264NalType : hevcNalType;
const nalTypesI = firstI ? annexBNalUnits(firstI.data).map(nalType) : [];
const sps = firstI ? annexBNalUnits(firstI.data).find((n) => (codec === "h264" ? h264NalType(n) === 7 : hevcNalType(n) === 33)) : null;

// Frame numbers: are they contiguous?
const video = packets.filter((p) => p.type === 0xfd || p.type === 0xfc);
let gaps = 0;
for (let i = 1; i < video.length; i++) if (video[i].frameNo !== video[i - 1].frameNo + 1) gaps++;
const iFrameNos = video.filter((p) => p.type === 0xfd).map((p) => p.frameNo);
const gop = iFrameNos.length > 1 ? iFrameNos[1] - iFrameNos[0] : null;

const report = {
  file: inFile,
  bytes: buf.length,
  transportFrames: frames.length,
  transportCmds: cmdCounts,
  unparsedTail: rest.length,
  avPackets: packets.length,
  avMagic: packets[0]?.magic,
  avTypes: typeCounts,
  badTrailers: trailerBad,
  firstIFrame: firstI ? { frameNo: firstI.frameNo, ext: firstI.ext, nalTypes: nalTypesI, bytes: firstI.data.length } : null,
  spsResolution: sps ? (codec === "hevc" ? hevcSpsResolution(sps) : "h264 SPS parse not implemented") : null,
  videoFrames: video.length,
  frameNumberGaps: gaps,
  gopFrames: gop,
};
process.stdout.write(JSON.stringify(report, null, 2) + "\n");

if (outFile && firstI) {
  const fps = firstI.ext.fps || 25;
  const start = video.indexOf(firstI);
  const slice = video.slice(start, start + Math.round(fps * seconds));
  fs.writeFileSync(outFile, Buffer.concat(slice.map((p) => p.data)));
  process.stdout.write(`wrote ${slice.length} frames (~${seconds}s at ${fps} fps) to ${outFile}\n`);
}

// ---------- minimal HEVC SPS parser (resolution only) ----------
function hevcSpsResolution(nal) {
  const rbsp = [];
  for (let i = 2; i < nal.length; i++) {
    if (i >= 4 && nal[i] === 3 && nal[i - 1] === 0 && nal[i - 2] === 0) continue;
    rbsp.push(nal[i]);
  }
  let bit = 0;
  const u = (n) => { let v = 0; for (let k = 0; k < n; k++) { v = (v << 1) | ((rbsp[bit >> 3] >> (7 - (bit & 7))) & 1); bit++; } return v; };
  const ue = () => { let z = 0; while (u(1) === 0) z++; return (1 << z) - 1 + u(z); };
  u(4); const maxSub = u(3); u(1);
  bit += 96; // general profile_tier_level
  const subProfile = []; const subLevel = [];
  for (let i = 0; i < maxSub; i++) { subProfile.push(u(1)); subLevel.push(u(1)); }
  if (maxSub > 0) for (let i = maxSub; i < 8; i++) u(2);
  for (let i = 0; i < maxSub; i++) { if (subProfile[i]) bit += 88; if (subLevel[i]) bit += 8; }
  ue(); const chroma = ue(); if (chroma === 3) u(1);
  const w = ue(); const h = ue();
  let crop = { l: 0, r: 0, t: 0, b: 0 };
  if (u(1)) crop = { l: ue(), r: ue(), t: ue(), b: ue() };
  const sub = chroma === 1 ? 2 : 1;
  return { coded: `${w}x${h}`, display: `${w - sub * (crop.l + crop.r)}x${h - sub * (crop.t + crop.b)}`, chromaFormat: chroma };
}
