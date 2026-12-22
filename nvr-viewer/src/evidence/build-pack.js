// Builds one evidence pack: fingerprints the saved recording, adds a watermarked copy when asked,
// writes the export certificate and a SHA256SUMS list, and puts everything in one zip file.
// Works in a folder of its own, which is removed afterwards whatever happens.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { digestBuffer, digestFile } from './file-digest.js';
import { mp4DurationSecs } from './mp4-duration.js';
import { writeZip } from './zip.js';
import {
  buildCertificate, certificateHtml, certificateJson, checksumsText,
} from './certificate.js';
import {
  FONT_FILE, OUTPUT_FILE, TEXT_FILE, runWatermark, watermarkLines, watermarkWallMs,
} from './watermark.js';
import { formatClock, parseClock } from '../recordings/clock.js';
import { isPartial } from '../clips/export-parts.js';

/** A first picture this far before the requested start (or after its end) is not believed. */
const FIRST_PICTURE_TRUST_SECS = 60;

/** The first picture's time when it is believable for the requested range, else null. */
function believedStart(firstPicture, from, asked) {
  const first = parseClock(firstPicture);
  if (first === null || first < from - FIRST_PICTURE_TRUST_SECS) return null;
  return asked !== null && first >= asked ? null : first;
}

/**
 * The time range the video holds. Where the recording time of its first picture is known (a CP
 * Plus save notes it: the keyframe at or up to a few seconds before the requested start), the
 * range runs from there for the file's length; otherwise it is counted from the requested start
 * and is only approximate (`approximate: true`). `complete`: the video covers the requested range
 * to its end (within the slack an export allows); null when not known.
 * @param {string|null} start  requested start @param {number|null} durationSecs  measured length
 * @param {string|null} [requestedEnd] @param {string|null} [firstPicture]  "YYYY-MM-DDTHH:MM:SS"
 * @returns {{ start: string|null, end: string|null, durationSecs: number|null, complete: boolean|null,
 *   approximate: boolean|null, earlierSecs?: number }}
 */
export function containedRange(start, durationSecs, requestedEnd = null, firstPicture = null) {
  const from = parseClock(start);
  if (from === null || durationSecs === null) {
    return Object.freeze({ start: null, end: null, durationSecs, complete: null, approximate: null });
  }
  const asked = parseClock(requestedEnd);
  const first = believedStart(firstPicture, from, asked);
  const begins = first ?? from;
  const ends = begins + Math.round(durationSecs);
  // Complete: it starts by the requested start and runs to the requested end (within the slack).
  const complete = asked === null ? null : begins <= from && !isPartial(begins + durationSecs - from, asked - from);
  return Object.freeze({
    start: formatClock(begins), end: formatClock(ends), durationSecs, complete, approximate: first === null,
    ...(first === null ? {} : { earlierSecs: Math.max(0, from - first) }),
  });
}

/**
 * @typedef {{ id: string, clipId: string, watermark: boolean, exportedBy: string, exportedByVerified?: boolean, cameraName: string,
 *   createdAt: number }} PackSpec
 * @typedef {{ cameraNo: number, start: string|null, end: string|null, stamp: string, startedAt?: string|null }} ClipFacts
 *   start/end: the requested range; startedAt: the recording time of the video's first picture, when known
 */

async function addWatermark({ spec, clipPath, workDir, facts, recorder, exportedAt, durationSecs, deps }) {
  const lines = watermarkLines({
    cameraNo: facts.cameraNo, cameraName: spec.cameraName, recorderName: recorder.name,
    start: facts.start, end: facts.end, exportedBy: spec.exportedBy, exportedAtUtc: exportedAt.toISOString(),
  });
  await fs.copyFile(deps.fontFile, path.join(workDir, FONT_FILE));
  await fs.writeFile(path.join(workDir, TEXT_FILE), lines.join('\n'), 'utf8');
  await runWatermark({
    ffmpegBin: deps.ffmpegBin, input: path.resolve(clipPath), cwd: workDir, wallMs: watermarkWallMs(durationSecs),
    spawnFn: deps.spawnFn, setPriority: deps.setPriority,
  });
  const file = path.join(workDir, OUTPUT_FILE);
  return { lines, file, digest: await digestFile(file) };
}

/**
 * @param {{ spec: PackSpec, clipPath: string, facts: ClipFacts, recorder: ReturnType<typeof import('./certificate.js').recorderFacts>,
 *   workDir: string, outPath: string, onStep: (step: string) => void,
 *   deps: { ffmpegBin: string, fontFile: string|null, appVersion: string, now: () => number, spawnFn?: Function, setPriority?: Function } }} job
 * @returns {Promise<{ size: number, files: { name: string, role: string, size: number, sha256: string }[] }>}
 */
export async function buildPack({ spec, clipPath, facts, recorder, workDir, outPath, onStep, deps }) {
  await fs.mkdir(workDir, { recursive: true });
  try {
    onStep('checking');
    const original = await digestFile(clipPath);
    const durationSecs = await mp4DurationSecs(clipPath);
    const exportedAt = new Date(deps.now());
    const base = `camera${facts.cameraNo}-${facts.stamp}`;
    const videos = [{ name: `${base}-original.mp4`, role: 'original', path: clipPath, digest: original }];
    let lines = [];
    if (spec.watermark) {
      onStep('watermarking');
      const marked = await addWatermark({ spec, clipPath, workDir, facts, recorder, exportedAt, durationSecs, deps });
      lines = marked.lines;
      videos.push({ name: `${base}-watermarked.mp4`, role: 'watermarked', path: marked.file, digest: marked.digest });
    }
    onStep('packing');
    const files = videos.map((v) => ({ name: v.name, role: v.role, size: v.digest.size, sha256: v.digest.sha256 }));
    const cert = buildCertificate({
      packId: spec.id, appVersion: deps.appVersion, exportedAt, exportedBy: spec.exportedBy, exportedByVerified: spec.exportedByVerified === true, recorder,
      camera: { number: facts.cameraNo, name: spec.cameraName }, requested: { start: facts.start, end: facts.end },
      contained: containedRange(facts.start, durationSecs, facts.end, facts.startedAt ?? null), files, watermark: { applied: spec.watermark, lines },
    });
    const texts = [
      { name: 'certificate.json', data: Buffer.from(certificateJson(cert), 'utf8') },
      { name: 'certificate.html', data: Buffer.from(certificateHtml(cert), 'utf8') },
    ].map((t) => ({ ...t, digest: digestBuffer(t.data) }));
    const sums = Buffer.from(checksumsText([...videos, ...texts].map((f) => ({ name: f.name, sha256: f.digest.sha256 }))), 'utf8');
    const entries = [
      ...videos.map((v) => ({ name: v.name, path: v.path, size: v.digest.size, crc32: v.digest.crc32 })),
      ...texts.map((t) => ({ name: t.name, data: t.data, size: t.digest.size, crc32: t.digest.crc32 })),
      { name: 'SHA256SUMS.txt', data: sums, ...digestBuffer(sums) },
    ];
    const part = `${outPath}.part`;
    const size = await writeZip(part, entries, { date: exportedAt });
    await fs.rename(part, outPath);
    return { size, files };
  } finally {
    await fs.rm(workDir, { recursive: true, force: true }).catch(() => undefined);
    await fs.rm(`${outPath}.part`, { force: true }).catch(() => undefined);
  }
}
