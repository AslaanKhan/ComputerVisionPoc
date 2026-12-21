// Saved video on this server: clips recorded from a live tile, and recordings exported from a
// recorder to MP4 (Hikvision for now). Both are ffmpeg stream copies kept in the clips folder;
// the browser lists them, downloads them, plays them (at any speed) and deletes them.
import { fail, ok, readJson } from './http-utils.js';
import { sendFile } from './send-file.js';
import { streamName } from '../nvr-service.js';
import { formatClock } from '../recordings/clock.js';
import { ClipError, parseClipId } from '../clips/mp4-jobs.js';
import {
  DEFAULT_CLIP_MAX_SECS, MAX_EXPORT_SECS, exportWallLimitMs, isExportSource, liveInputArgs, liveWallLimitMs, localStamp,
  recordingInputArgs, validateExportRequest,
} from '../clips/clip-sources.js';
import { playbackStreamName } from '../recordings/playback-streams.js';

const NVR = '(?<id>[a-f0-9]{8})';
const CLIP = '(?<clip>(?:live|rec)_[a-f0-9]{8}_\\d{1,5}_\\d{8}T\\d{6}_[a-f0-9]{6})';
const STREAM_ID_RE = /^\d{3,5}$/;
const NO_CLIPS = 'Saving video is not set up on this server.';
const NOT_LIVE = "This camera's live video isn't available right now, so it cannot be recorded.";
const NO_EXPORT = "Saving recordings from this recorder isn't available yet.";
const NO_PLAY_STREAM = 'The recording could not be opened for saving. Try again in a moment.';
const CLIP_STATUS = Object.freeze({ UNAVAILABLE: 503, BUSY: 409, LIMIT: 409, NOT_FOUND: 404, VALIDATION: 400, NOT_LIVE: 409 });
const RECORDER_STATUS = Object.freeze({ UNREACHABLE: 504, TIMEOUT: 504, NOT_SUPPORTED: 409, CANCELLED: 499 });

/** Answers a refusal from the clip store or the recorder; anything else is a bug and is rethrown. */
function sendError(res, err) {
  if (err instanceof ClipError) return fail(res, CLIP_STATUS[err.code] ?? 409, err.message, { code: err.code });
  if (err?.name === 'IsapiError') return fail(res, RECORDER_STATUS[err.code] ?? 502, err.message, { code: err.code });
  throw err;
}

/** The name a saved video downloads as. */
export function downloadName(clip) {
  if (clip.kind === 'rec') return `recording-camera${clip.source}-${clip.id.split('_')[3]}.mp4`;
  return `clip-stream${clip.source}-${clip.id.split('_')[3]}.mp4`;
}

/**
 * @param {{ store: { get: (id: string) => object|null }, service: object,
 *   clips: ReturnType<typeof import('../clips/mp4-jobs.js').createMp4Jobs>|null,
 *   ensureStream: (name: string) => Promise<boolean>, clipMaxSecs?: number, now?: () => number,
 *   playback?: ReturnType<typeof import('../recordings/playback-streams.js').createPlaybackStreams> }} deps
 *   without `clips` every route answers that saving video is not set up; exports need `playback`
 *   (the recording is registered with go2rtc as a play stream and read back from the loopback)
 * @returns {import('./http-utils.js').Route[]}
 */
export function clipRoutes({ store, service, clips, ensureStream, playback = null, clipMaxSecs = DEFAULT_CLIP_MAX_SECS, now = Date.now }) {
  /** "nvrId:streamId" -> the live clip being started, so presses that arrive together share it. */
  const startingLive = new Map();
  const findNvr = (res, id) => {
    const nvr = store.get(id);
    if (!nvr) fail(res, 404, 'Recorder not found.', { code: 'NOT_FOUND' });
    return nvr;
  };
  const withClips = (handler) => async (ctx) => {
    if (!clips) return fail(ctx.res, 503, NO_CLIPS, { code: 'UNAVAILABLE' });
    try { return await handler(ctx); } catch (err) { return sendError(ctx.res, err); }
  };

  async function list({ res }) {
    if (!clips) return ok(res, { available: false, reason: NO_CLIPS, clips: [] });
    const ffmpeg = await clips.available();
    return ok(res, { ...ffmpeg, maxClipSecs: clipMaxSecs, maxExportSecs: MAX_EXPORT_SECS, clips: await clips.list() });
  }

  async function launchLive(nvr, streamId) {
    const ffmpeg = await clips.available();
    if (!ffmpeg.available) throw new ClipError('UNAVAILABLE', ffmpeg.reason);
    const name = streamName(nvr.id, streamId);
    if (!(await ensureStream(name))) throw new ClipError('NOT_LIVE', NOT_LIVE);
    return clips.start({
      kind: 'live', nvrId: nvr.id, source: streamId, stamp: localStamp(new Date(now())),
      inputArgs: liveInputArgs(name), maxSecs: clipMaxSecs, wallLimitMs: liveWallLimitMs(clipMaxSecs), meta: { streamId },
    });
  }

  async function startLive({ req, res, params }) {
    const nvr = findNvr(res, params.id);
    if (!nvr) return undefined;
    const streamId = String((await readJson(req))?.streamId ?? '');
    if (!STREAM_ID_RE.test(streamId)) return fail(res, 400, 'Choose a camera stream.', { code: 'VALIDATION' });
    // A second press on the same tile gets the clip already being recorded (or being started).
    const already = clips.running().find((j) => j.kind === 'live' && j.nvrId === nvr.id && j.source === Number(streamId));
    if (already) return ok(res, already);
    const key = `${nvr.id}:${streamId}`;
    let pending = startingLive.get(key);
    const first = !pending;
    if (first) {
      pending = launchLive(nvr, streamId).finally(() => startingLive.delete(key));
      startingLive.set(key, pending);
    }
    return ok(res, await pending, first ? 201 : 200);
  }

  async function startExport({ req, res, params }) {
    const nvr = findNvr(res, params.id);
    if (!nvr) return undefined;
    const request = validateExportRequest(await readJson(req));
    if (request.error) return fail(res, 400, request.error, { code: 'VALIDATION' });
    const ffmpeg = await clips.available();
    if (!ffmpeg.available) return fail(res, 503, ffmpeg.reason, { code: 'UNAVAILABLE' });
    const { cameraNo, start, end, stamp } = request.value;
    // go2rtc holds the recorder's login / the gateway token; ffmpeg only sees the loopback name.
    const name = playbackStreamName(nvr.id, cameraNo, start);
    // A CP Plus recording is downloaded (PlayBack.download, faster than real time).
    const source = await service.playbackSource(nvr, { cameraNo, start, end, name, kind: 'download' });
    const endSession = () => service.endPlayback?.(name);
    if (!playback || !isExportSource(source)) { endSession(); return fail(res, 409, NO_EXPORT, { code: 'NOT_SUPPORTED' }); }
    if (!(await playback.open(name, [source]))) { endSession(); return fail(res, 503, NO_PLAY_STREAM, { code: 'UNAVAILABLE' }); }
    const closeStream = () => { endSession(); return playback.close(name); };
    try {
      const clip = await clips.start({
        kind: 'rec', nvrId: nvr.id, source: cameraNo, stamp, inputArgs: recordingInputArgs(name), maxSecs: end - start,
        wallLimitMs: exportWallLimitMs(end - start), meta: { cameraNo, start: formatClock(start), end: formatClock(end) },
        onEnd: closeStream,
        // go2rtc opens a finished playback again while ffmpeg still reads it: end the file there.
        watchEnd: true,
      });
      return ok(res, clip, 201);
    } catch (err) {
      await closeStream().catch(() => undefined);
      throw err;
    }
  }

  async function status({ res, params }) {
    const clip = await clips.status(params.clip);
    return clip ? ok(res, clip) : fail(res, 404, 'That video does not exist.', { code: 'NOT_FOUND' });
  }

  async function stop({ res, params }) {
    const clip = await clips.stop(params.clip);
    return clip ? ok(res, clip) : fail(res, 404, 'That video does not exist.', { code: 'NOT_FOUND' });
  }

  async function file({ req, res, params, url }) {
    const found = await clips.file(params.clip);
    if (!found) return fail(res, 404, 'That video is not ready, or does not exist.', { code: 'NOT_FOUND' });
    // The name comes from the id itself: the video may be deleted while this answer starts.
    const clip = { ...parseClipId(params.clip), id: params.clip };
    const download = url.searchParams.get('download') === '1';
    return sendFile(req, res, found, { contentType: 'video/mp4', downloadName: download ? downloadName(clip) : undefined });
  }

  async function remove({ res, params }) {
    if (!(await clips.remove(params.clip))) return fail(res, 404, 'That video does not exist.', { code: 'NOT_FOUND' });
    return ok(res, { id: params.clip, deleted: true });
  }

  return [
    { method: 'GET', pattern: /^\/api\/clips$/, handler: list },
    { method: 'POST', pattern: new RegExp(`^/api/nvrs/${NVR}/clips$`), handler: withClips(startLive) },
    { method: 'POST', pattern: new RegExp(`^/api/nvrs/${NVR}/exports$`), handler: withClips(startExport) },
    { method: 'GET', pattern: new RegExp(`^/api/clips/${CLIP}$`), handler: withClips(status) },
    { method: 'POST', pattern: new RegExp(`^/api/clips/${CLIP}/stop$`), handler: withClips(stop) },
    { method: 'GET', pattern: new RegExp(`^/api/clips/${CLIP}/file$`), handler: withClips(file) },
    { method: 'DELETE', pattern: new RegExp(`^/api/clips/${CLIP}$`), handler: withClips(remove) },
  ];
}
