// Where saved video comes from, as ffmpeg input options: a camera's live stream, or a recording
// played back by a recorder (the ISUP gateway's /playback, or a Hikvision recorder's own RTSP
// playback) registered as a play stream. Both are read back from go2rtc on this machine, so no
// login or gateway token is ever on ffmpeg's command line. A CP Plus download is the exception:
// ffmpeg reads it straight from this app's loopback server (exportInput), with only that server's
// own per-process token in the URL. Also the limits on how long each may be.
import { parseClock, compactClock } from '../recordings/clock.js';
import { PLAYBACK_NAME_RE } from '../recordings/playback-streams.js';
import { readRtspPort } from '../media/rtsp-port.js';

/** go2rtc's RTSP server, on the loopback only (see media/go2rtc.js). */
export const GO2RTC_RTSP = `rtsp://127.0.0.1:${readRtspPort()}`;
export const DEFAULT_CLIP_MAX_SECS = 600;
const MIN_CLIP_SECS = 10;
const MAX_CLIP_SECS = 3600;
/** One export covers at most this much of a recording. */
export const MAX_EXPORT_SECS = 30 * 60;
const MIN_EXPORT_SECS = 1;
/** Extra time a job may run past its length before it is stopped (slow start, slow recorder). */
const START_SLACK_MS = 60_000;
const STREAM_NAME_RE = /^nvr_[a-f0-9]{8}_\d{3,5}$/;
const MAX_CAMERA_NO = 256;
/** ffmpeg gives up on a source that sends nothing for this long (RTSP -timeout is in microseconds). */
const RTSP_TIMEOUT_US = 30_000_000;
/** Saved videos may use at most this many GB in all (NVR_APP_CLIPS_MAX_GB). */
export const DEFAULT_CLIPS_MAX_GB = 20;

/**
 * Most GB saved videos may use (NVR_APP_CLIPS_MAX_GB): a positive number, else 20.
 * @param {string|undefined} raw @returns {number}
 */
export function readClipsMaxGb(raw) {
  const text = String(raw ?? '').trim();
  if (!/^\d+(\.\d+)?$/.test(text)) return DEFAULT_CLIPS_MAX_GB;
  const n = Number(text);
  return n > 0 ? n : DEFAULT_CLIPS_MAX_GB;
}

/** go2rtc's stream `name` over RTSP (TCP), ended by ffmpeg when it stalls. */
const go2rtcInput = (name) => ['-rtsp_transport', 'tcp', '-timeout', String(RTSP_TIMEOUT_US), '-i', `${GO2RTC_RTSP}/${name}`];

/**
 * Longest live clip in seconds (NVR_APP_CLIP_MAX_SECS): a whole number from 10 to 3600, else 600.
 * @param {string|undefined} raw @returns {number}
 */
export function readClipMaxSecs(raw) {
  if (!/^\d+$/.test(String(raw ?? '').trim())) return DEFAULT_CLIP_MAX_SECS;
  const n = Number(String(raw).trim());
  return n >= MIN_CLIP_SECS && n <= MAX_CLIP_SECS ? n : DEFAULT_CLIP_MAX_SECS;
}

/**
 * ffmpeg input for a live stream go2rtc already serves.
 * @param {string} streamName  e.g. "nvr_0a1b2c3d_101" (checked) @returns {string[]}
 */
export function liveInputArgs(streamName) {
  if (!STREAM_NAME_RE.test(streamName)) throw new Error('Not a live stream name.');
  return go2rtcInput(streamName);
}

/** How long a live clip job may run in all. @param {number} maxSecs */
export const liveWallLimitMs = (maxSecs) => maxSecs * 1000 + START_SLACK_MS;

/**
 * Whether a source from nvr-service.playbackSource may be exported: "ffmpeg:<gateway url>#input=isuppb…"
 * (the gateway's MPEG-PS), "rtsp://…" (the recorder's own playback), or a CP Plus download from
 * this app's loopback server ("ffmpeg:http://127.0.0.1:<port>/cpplus-playback/…#input=cpplus…").
 * Nothing else is registered.
 * @param {string|null} source @returns {boolean}
 */
export function isExportSource(source) {
  const text = String(source ?? '');
  return text.startsWith('rtsp://') || /^ffmpeg:https?:\/\/[^#\s]+#input=isuppb(?:#|$)/.test(text)
    || /^ffmpeg:http:\/\/127\.0\.0\.1:\d{1,5}\/cpplus-playback\/[^#\s]+#input=cpplus(?:#|$)/.test(text);
}

/**
 * ffmpeg input for a recording registered with go2rtc as a play stream (see playback-streams.js).
 * @param {string} playName  e.g. "nvr_0a1b2c3d_pb_3_1766311200_abcdef" (checked) @returns {string[]}
 */
export function recordingInputArgs(playName) {
  if (!PLAYBACK_NAME_RE.test(String(playName ?? ''))) throw new Error('Not a play stream name.');
  return go2rtcInput(playName);
}

const CPPLUS_DOWNLOAD_RE = /^ffmpeg:(http:\/\/127\.0\.0\.1:\d{1,5}\/cpplus-playback\/[a-f0-9]{8}\/[A-Za-z0-9_]{1,64}\?token=[\w%.~-]{1,200})#input=cpplus(?:#|$)/;
/** ffmpeg's look at a CP Plus download before it writes (as go2rtc's "cpplus" input, media/go2rtc.js). */
const CPPLUS_PROBE = Object.freeze(['-f', 'dhav', '-probesize', '500000', '-analyzeduration', '1000000']);

/**
 * ffmpeg input for an export. A CP Plus download is read straight from this app's loopback server,
 * not through go2rtc: go2rtc only passes on what arrives once its reader is playing, so the first
 * seconds were lost, and nothing there needs a live pace. Its URL carries only this app's own
 * loopback token (redacted in every error text), never a recorder login. Anything else is read
 * back from go2rtc as the play stream `playName`.
 * @param {string} source  from nvr-service.playbackSource (checked with isExportSource)
 * @param {string} playName @returns {{ inputArgs: string[], direct: boolean }}
 */
export function exportInput(source, playName) {
  const direct = CPPLUS_DOWNLOAD_RE.exec(String(source ?? ''));
  if (direct) return { inputArgs: [...CPPLUS_PROBE, '-i', direct[1]], direct: true };
  return { inputArgs: recordingInputArgs(playName), direct: false };
}

/** How long an export job may run in all: the recorder may send no faster than real time. */
export const exportWallLimitMs = (secs) => secs * 2000 + START_SLACK_MS;

/**
 * POST /exports body: { camera, start, end } on the recorder's clock ("YYYY-MM-DDTHH:MM:SS").
 * @param {unknown} body
 * @returns {{ value?: { cameraNo: number, start: number, end: number, stamp: string }, error?: string }}
 */
export function validateExportRequest(body) {
  const cameraNo = Number(body?.camera);
  if (typeof body?.camera === 'boolean' || !Number.isInteger(cameraNo) || cameraNo < 1 || cameraNo > MAX_CAMERA_NO) {
    return { error: 'Choose a camera.' };
  }
  const start = parseClock(body?.start);
  const end = parseClock(body?.end);
  if (start === null || end === null) return { error: 'start and end must be times like 2026-12-21T10:15:00.' };
  if (end - start < MIN_EXPORT_SECS) return { error: 'The end must be after the start.' };
  if (end - start > MAX_EXPORT_SECS) return { error: `Save at most ${MAX_EXPORT_SECS / 60} minutes at a time.` };
  return { value: Object.freeze({ cameraNo, start, end, stamp: compactClock(start) }) };
}

/**
 * "YYYYMMDDTHHMMSS" for a local time (the live clip's file name).
 * @param {Date} date @returns {string}
 */
export function localStamp(date) {
  const p = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}T${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`;
}
