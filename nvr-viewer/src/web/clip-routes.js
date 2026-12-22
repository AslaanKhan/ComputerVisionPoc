// Saved video on this server: clips recorded from a live tile, and recordings exported from a
// recorder to MP4 (Hikvision for now). Both are ffmpeg stream copies kept in the clips folder;
// the browser lists them, downloads them, plays them (at any speed) and deletes them.
import { fail, ok, readParsed } from './http-utils.js';
import { sendFile } from './send-file.js';
import { streamName } from '../nvr-service.js';
import { clockSecondsAt, formatClock } from '../recordings/clock.js';
import { ClipError, parseClipId } from '../clips/mp4-jobs.js';
import {
  DEFAULT_CLIP_MAX_SECS, MAX_EXPORT_SECS, exportInput, exportWallLimitMs, isExportSource, liveInputArgs, liveWallLimitMs, localStamp,
} from '../clips/clip-sources.js';
import { SAVE_LEAD_SECS } from '../cpplus/start-trim.js';
import { playbackStreamName } from '../recordings/playback-streams.js';
import { ORG, cameraFromBody, clipItemParam, clipParam } from './resolvers.js';
import { BODY_CAMERA, cameraOfStream } from './body-camera.js';
import {
  cameraObligations, clipCamera, createSessionOwners, filterItems, playbackWindowOf, recorderTimeZone,
} from './list-filter.js';
import { inReadScope } from './request-scope.js';
import { TenancyError } from '../tenancy/errors.js';
import { sendTenancyError } from './tenancy-route-kit.js';
import { estimatedVideoBytes } from '../tenancy/usage-meter.js';

const NVR = '(?<id>[a-f0-9]{8})';
const CLIP = '(?<clip>(?:live|rec)_[a-f0-9]{8}_\\d{1,5}_\\d{8}T\\d{6}_[a-f0-9]{6})';
/** Whoever may make a saved video on a camera: they reach their own (stop, delete, list) without exports.read. */
const MAKERS = Object.freeze(['clips.record', 'exports.create', 'exports.manage']);
/** The user behind a request (a saved recording keeps it), or null. */
const userOf = (context) => (context.principal?.kind === 'user' && context.principal.userId) || null;
/** Who made a video, as this server remembers it while it runs: a user, or an API key; else null. */
function makerKeyOf(context) {
  const p = context.principal ?? {};
  if (p.kind === 'user' && p.userId) return `user:${p.userId}`;
  if (p.kind === 'apiKey' && p.apiKey?.id) return `apiKey:${p.apiKey.id}`;
  return null;
}
/** A download (?download=1) also needs exports.download; playing it in the page needs exports.read only. */
const downloadPerm = ({ url }) => (url.searchParams.get('download') === '1' ? ['exports.download'] : []);
const NO_CLIPS = 'Saving video is not set up on this server.';
const NOT_LIVE = "This camera's live video isn't available right now, so it cannot be recorded.";
const NO_EXPORT = "Saving recordings from this recorder isn't available yet.";
const NO_PLAY_STREAM = 'The recording could not be opened for saving. Try again in a moment.';
const TOO_OLD = 'Recordings from that time are outside your access.';
const CLIP_STATUS = Object.freeze({ UNAVAILABLE: 503, BUSY: 409, LIMIT: 409, NOT_FOUND: 404, VALIDATION: 400, NOT_LIVE: 409 });
const RECORDER_STATUS = Object.freeze({ UNREACHABLE: 504, TIMEOUT: 504, NOT_SUPPORTED: 409, CANCELLED: 499 });

/** Answers a refusal from the clip store, the plan's limits or the recorder; anything else is a bug and is rethrown. */
function sendError(res, err) {
  if (err instanceof TenancyError) return sendTenancyError(res, err);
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
 * The stretch of an export the principal may save (spec §9.3): it must start inside its camera's playback window
 * (playback.view's, as a play session's), and is cut at the window's end. Null when nothing of it is allowed.
 * @param {import('./context.js').RequestContext} context @param {string} recorderId
 * @param {{ cameraNo: number, start: number, end: number }} asked  recorder-clock seconds
 * @returns {{ start: number, end: number }|null}
 */
export function exportRange(context, recorderId, { cameraNo, start, end }) {
  const obligations = cameraObligations(context, 'playback.view', recorderId, cameraNo);
  if (!obligations) return null;
  const { from, to } = playbackWindowOf(context, recorderId, obligations);
  if (from !== null && start < from) return null;
  const until = to === null ? end : Math.min(end, to);
  return until > start ? { start, end: until } : null;
}

/**
 * Ends a save's reserved place (spec §6.3): a kept video counts its bytes, and an export the minutes it
 * holds; a video not kept gives the place back.
 * @param {import('../tenancy/usage-meter.js').Reservation|null} place @param {object} clip @param {number|null} exportSecs
 */
async function settleSaved(place, clip, exportSecs = null) {
  if (!place) return;
  if (clip?.state !== 'done') { place.release(); return; }
  await place.settle({ seconds: exportSecs === null ? 0 : (clip.receivedSecs ?? exportSecs), bytes: clip.size ?? 0 });
}

/**
 * @param {{ store: { get: (id: string) => object|null }, service: object,
 *   clips: ReturnType<typeof import('../clips/mp4-jobs.js').createMp4Jobs>|null,
 *   ensureStream: (name: string) => Promise<boolean>, clipMaxSecs?: number, now?: () => number,
 *   playback?: ReturnType<typeof import('../recordings/playback-streams.js').createPlaybackStreams>,
 *   notes?: ReturnType<typeof import('../clips/export-notes.js').createExportNotes>|null,
 *   meter?: import('../tenancy/usage-meter.js').UsageMeter|null }} deps
 *   without `clips` every route answers that saving video is not set up; exports need `playback`
 *   (the recording is registered with go2rtc as a play stream and read back from the loopback);
 *   `notes` keeps what each export asked for, for its evidence pack (src/evidence); `meter` (Postgres) checks
 *   the plan's export minutes and storage before a save starts and counts what was kept and deleted
 *   (409 LIMIT_REACHED when it does not fit); without it saving is unlimited
 * @returns {import('./http-utils.js').Route[]}
 */
export function clipRoutes({
  store, service, clips, ensureStream, playback = null, clipMaxSecs = DEFAULT_CLIP_MAX_SECS, now = Date.now, notes = null, meter = null,
}) {
  /** "nvrId:streamId" -> the live clip being started, so presses that arrive together share it. */
  const startingLive = new Map();
  /**
   * Who made each video (spec §9.3: the maker stops and deletes it, and always sees it listed): remembered
   * while the server runs; a saved recording's maker is also kept with its note (notes.madeBy), so it
   * outlives a restart. Everyone who pressed record on a tile that was already recording shares the clip.
   */
  const makers = createSessionOwners();
  const noteMaker = (clip, context) => {
    const key = makerKeyOf(context);
    if (clip?.id && key) makers.add(clip.id, key);
    return clip;
  };
  /** The saved recordings this user asked for, kept with their notes (none without notes or a user). */
  const savedBy = async (context) => {
    const me = userOf(context);
    if (!me || typeof notes?.madeBy !== 'function') return new Set();
    return new Set(await inReadScope(context, () => notes.madeBy(me)));
  };
  /** Did the asker make this video? */
  const madeIt = async (id, context) => {
    const key = makerKeyOf(context);
    if (key && makers.has(id, key)) return true;
    return (await savedBy(context)).has(id);
  };
  const CREATOR_OR_MANAGE = Object.freeze({ orPerm: 'exports.manage', isOwner: ({ params, context }) => madeIt(params.clip, context) });
  const CREATOR_OR_READ = Object.freeze({ orPerm: 'exports.read', isOwner: ({ params, context }) => madeIt(params.clip, context) });
  const findNvr = async (res, id) => {
    const nvr = await store.get(id);
    if (!nvr) fail(res, 404, 'Recorder not found.', { code: 'NOT_FOUND' });
    return nvr;
  };
  const withClips = (handler) => async (ctx) => {
    if (!clips) return fail(ctx.res, 503, NO_CLIPS, { code: 'UNAVAILABLE' });
    try { return await handler(ctx); } catch (err) { return sendError(ctx.res, err); }
  };

  /** A saved recording's details from its note, once the server has restarted and forgotten them. */
  async function withNote(clip) {
    if (!notes || clip.kind !== 'rec' || clip.state !== 'done') return clip;
    const note = await notes.read(clip.id);
    if (!note) return clip;
    return {
      ...clip,
      meta: clip.meta?.start ? clip.meta : { cameraNo: note.cameraNo, start: note.start, end: note.end },
      receivedSecs: clip.receivedSecs ?? note.containedSecs ?? null,
      partial: clip.partial ?? note.partial ?? false,
    };
  }

  async function list({ res, context }) {
    if (!clips) return ok(res, { available: false, reason: NO_CLIPS, clips: [] });
    const ffmpeg = await clips.available();
    // Only the clips of cameras this principal may see exports of, and their own (§9.3).
    const all = await clips.list();
    const visible = new Set(filterItems(context, 'exports.read', all, (c) => clipCamera(c.id)).map((c) => c.id));
    const key = makerKeyOf(context);
    const saved = all.some((c) => !visible.has(c.id)) ? await savedBy(context) : new Set();
    const own = (c) => (key !== null && makers.has(c.id, key)) || saved.has(c.id);
    const shown = await Promise.all(all.filter((c) => visible.has(c.id) || own(c)).map(withNote));
    return ok(res, { ...ffmpeg, maxClipSecs: clipMaxSecs, maxExportSecs: MAX_EXPORT_SECS, clips: shown });
  }

  /**
   * What a live clip is noted with (its row in app.clips, Postgres): the camera it is taken from, and its
   * times on the recorder's clock, ending when it would at the longest; `ended(secs)` once it is kept.
   */
  function liveNoteOf(nvr, streamId, context) {
    const from = Math.floor(clockSecondsAt(now(), recorderTimeZone(context, nvr.id)));
    const asked = { cameraNo: cameraOfStream(streamId), start: formatClock(from), end: formatClock(from + clipMaxSecs), recorderName: nvr.name ?? '' };
    return Object.freeze({ asked, ended: (secs) => ({ ...asked, end: formatClock(from + secs), containedSecs: secs }) });
  }

  /** Seconds a live clip that ended holds, from when it started and ended (null when either is unknown). */
  const liveSecsOf = (clip) => (Number.isFinite(clip?.startedAt) && Number.isFinite(clip?.endedAt)
    ? Math.max(0, Math.round((clip.endedAt - clip.startedAt) / 1000)) : null);

  async function launchLive(nvr, streamId, context) {
    const ffmpeg = await clips.available();
    if (!ffmpeg.available) throw new ClipError('UNAVAILABLE', ffmpeg.reason);
    // The clip's place in the plan's storage, held until it ends (its size is known only then).
    const place = (await meter?.bind()?.reserve({ bytes: estimatedVideoBytes(clipMaxSecs) })) ?? null;
    const live = liveNoteOf(nvr, streamId, context);
    const createdBy = userOf(context);
    // Kept: its row says how long it is; its place counts what it holds (or is given back).
    const onEnd = async (clip) => {
      try {
        const secs = liveSecsOf(clip);
        if (clip?.state === 'done' && secs !== null) await notes?.note(clip.id, live.ended(secs), { createdBy });
      } finally {
        await settleSaved(place, clip);
      }
    };
    let clip;
    try {
      const name = streamName(nvr.id, streamId);
      if (!(await ensureStream(name))) throw new ClipError('NOT_LIVE', NOT_LIVE);
      clip = await clips.start({
        kind: 'live', nvrId: nvr.id, source: streamId, stamp: localStamp(new Date(now())),
        inputArgs: liveInputArgs(name), maxSecs: clipMaxSecs, wallLimitMs: liveWallLimitMs(clipMaxSecs), meta: { streamId },
        onEnd: place || notes ? onEnd : undefined,
      });
    } catch (err) {
      place?.release();
      throw err;
    }
    // Its row (Postgres): a guest link to it names its camera, and its maker outlives a restart. Once the
    // clip runs, its place is its onEnd's to settle, so this is outside the try above.
    await notes?.note(clip.id, live.asked, { onlyNew: true, createdBy });
    return clip;
  }

  async function startLive({ req, res, params, context }) {
    const nvr = await findNvr(res, params.id);
    if (!nvr) return undefined;
    const request = await readParsed(req, BODY_CAMERA.liveClip.parse);
    if (request.error) return fail(res, 400, request.error, { code: 'VALIDATION' });
    const { streamId } = request.value;
    // A second press on the same tile gets the clip already being recorded (or being started).
    const already = clips.running().find((j) => j.kind === 'live' && j.nvrId === nvr.id && j.source === Number(streamId));
    if (already) return ok(res, noteMaker(already, context));
    const key = `${nvr.id}:${streamId}`;
    let pending = startingLive.get(key);
    const first = !pending;
    if (first) {
      pending = launchLive(nvr, streamId, context).finally(() => startingLive.delete(key));
      startingLive.set(key, pending);
    }
    return ok(res, noteMaker(await pending, context), first ? 201 : 200);
  }

  /**
   * Opens a recording from `from` to `end` as a play stream for ffmpeg. go2rtc holds the recorder's
   * login / the gateway token; ffmpeg only sees the loopback name. A CP Plus recording is downloaded
   * (PlayBack.download, faster than real time).
   * @returns {Promise<{ name: string, close: () => Promise<unknown> } | { status: number, message: string, code: string }>}
   */
  async function openRecording(nvr, cameraNo, from, end) {
    const name = playbackStreamName(nvr.id, cameraNo, from);
    const source = await service.playbackSource(nvr, { cameraNo, start: from, end, name, kind: 'download' });
    const endSession = () => service.endPlayback?.(name);
    if (!isExportSource(source)) { endSession(); return { status: 409, message: NO_EXPORT, code: 'NOT_SUPPORTED' }; }
    const input = exportInput(source, name);
    // A CP Plus download is read by ffmpeg itself (clip-sources.js): no go2rtc stream to open.
    if (input.direct) {
      // The first picture's recording time is known only while the session is open.
      const firstSecs = () => service.savedFrom?.(nvr, name) ?? null;
      return { name, inputArgs: input.inputArgs, leadSecs: SAVE_LEAD_SECS, firstSecs, close: async () => { endSession(); } };
    }
    if (!playback) { endSession(); return { status: 409, message: NO_EXPORT, code: 'NOT_SUPPORTED' }; }
    if (!(await playback.open(name, [source]))) { endSession(); return { status: 503, message: NO_PLAY_STREAM, code: 'UNAVAILABLE' }; }
    return { name, inputArgs: input.inputArgs, leadSecs: 0, firstSecs: () => null, close: async () => { endSession(); return playback.close(name); } };
  }

  async function startExport({ req, res, params, context }) {
    const nvr = await findNvr(res, params.id);
    if (!nvr) return undefined;
    const request = await readParsed(req, BODY_CAMERA.export.parse);
    if (request.error) return fail(res, 400, request.error, { code: 'VALIDATION' });
    const range = exportRange(context, nvr.id, request.value);
    if (!range) return fail(res, 403, TOO_OLD, { code: 'PLAYBACK_TOO_OLD' });
    const ffmpeg = await clips.available();
    if (!ffmpeg.available) return fail(res, 503, ffmpeg.reason, { code: 'UNAVAILABLE' });
    const { cameraNo, stamp } = request.value;
    const { start, end } = range;
    // The export's minutes and expected size, held until it ends; given back if it never starts.
    const place = (await meter?.bind()?.reserve({ seconds: end - start, bytes: estimatedVideoBytes(end - start) })) ?? null;
    let launched = false;
    try {
      return await launchExport({ res, context, nvr, cameraNo, stamp, start, end, place, onLaunched: () => { launched = true; } });
    } finally {
      if (!launched) place?.release();
    }
  }

  /** startExport once its place is held: opens the recording and starts ffmpeg on it. */
  async function launchExport({ res, context, nvr, cameraNo, stamp, start, end, place, onLaunched }) {
    let current = await openRecording(nvr, cameraNo, start, end);
    if (!current.close) return fail(res, current.status, current.message, { code: current.code });
    const asked = { cameraNo, start: formatClock(start), end: formatClock(end), recorderName: nvr.name ?? '' };
    // Where the saved video really starts (the first part's first picture), noted before that
    // part's session closes; unknown (null) where the source does not say.
    const first = current;
    let startedAt = null;
    const noteStart = () => {
      if (startedAt !== null || current !== first) return;
      const secs = first.firstSecs();
      if (Number.isFinite(secs)) startedAt = formatClock(secs);
    };
    // The recorder's playback may stop well before the end: the export goes on from where it got to.
    const continueFrom = async (offsetSecs) => {
      // Never past the end asked for (and the playback window it was cut to).
      if (start + offsetSecs >= end) return null;
      noteStart();
      await current.close().catch(() => undefined);
      const next = await openRecording(nvr, cameraNo, start + offsetSecs, end);
      if (!next.close) return null;
      current = next;
      return { inputArgs: next.inputArgs };
    };
    const onEnd = async (clip) => {
      try {
        noteStart();
        await current.close();
        if (clip?.state === 'done') {
          await notes?.note(clip.id, { ...asked, containedSecs: clip.receivedSecs, partial: clip.partial, ...(startedAt ? { startedAt } : {}) },
            { createdBy: userOf(context) });
        }
      } finally {
        // Counted (or given back) even when closing the recording or noting it failed.
        await settleSaved(place, clip, end - start);
      }
    };
    try {
      const clip = await clips.start({
        kind: 'rec', nvrId: nvr.id, source: cameraNo, stamp, inputArgs: current.inputArgs, maxSecs: end - start, leadSecs: current.leadSecs,
        wallLimitMs: exportWallLimitMs(end - start), meta: { cameraNo, start: asked.start, end: asked.end },
        onEnd, continueFrom,
        // go2rtc opens a finished playback again while ffmpeg still reads it: end the file there.
        watchEnd: true,
      });
      onLaunched();
      noteMaker(clip, context);
      await notes?.note(clip.id, asked, { onlyNew: true, createdBy: userOf(context) });
      return ok(res, clip, 201);
    } catch (err) {
      await current.close().catch(() => undefined);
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
    const kept = await clips.status(params.clip);
    const removed = await clips.remove(params.clip);
    if (removed && kept?.state === 'done') await meter?.bind()?.freed(kept.size ?? 0);
    await notes?.forget(params.clip);
    if (!removed) return fail(res, 404, 'That video does not exist.', { code: 'NOT_FOUND' });
    return ok(res, { id: params.clip, deleted: true });
  }

  return [
    { method: 'GET', pattern: /^\/api\/clips$/, access: { perm: 'exports.read', anyOf: [...MAKERS], resource: ORG, filter: true }, handler: list },
    { method: 'POST', pattern: new RegExp(`^/api/nvrs/${NVR}/clips$`), access: { perm: 'clips.record', resource: cameraFromBody(BODY_CAMERA.liveClip) }, handler: withClips(startLive) },
    { method: 'POST', pattern: new RegExp(`^/api/nvrs/${NVR}/exports$`), access: { perm: 'exports.create', resource: cameraFromBody(BODY_CAMERA.export), also: ['playback.view'] }, handler: withClips(startExport) },
    // Its maker follows a video they made (the recording tile polls it) without exports.read.
    { method: 'GET', pattern: new RegExp(`^/api/clips/${CLIP}$`), access: { perm: 'exports.read', anyOf: [...MAKERS], resource: clipParam('clip'), owner: CREATOR_OR_READ }, handler: withClips(status) },
    // Stop and delete: the video's maker, or exports.manage (§9.3).
    { method: 'POST', pattern: new RegExp(`^/api/clips/${CLIP}/stop$`), access: { perm: 'exports.read', anyOf: [...MAKERS], resource: clipParam('clip'), owner: CREATOR_OR_MANAGE, audit: 'clip.stop', write: true }, handler: withClips(stop) },
    // The file (§9.3): exports.download, or exports.read to play it inline; ?download=1 needs exports.download.
    // Judged on the clip itself, so a clip guest link reaches its own clip only.
    { method: 'GET', pattern: new RegExp(`^/api/clips/${CLIP}/file$`), access: { perm: 'exports.download', anyOf: ['exports.read'], resource: clipItemParam('clip'), also: downloadPerm }, handler: withClips(file) },
    { method: 'DELETE', pattern: new RegExp(`^/api/clips/${CLIP}$`), access: { perm: 'exports.read', anyOf: [...MAKERS], resource: clipParam('clip'), owner: CREATOR_OR_MANAGE, audit: 'clip.delete', write: true }, handler: withClips(remove) },
  ];
}
