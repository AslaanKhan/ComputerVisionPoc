// Recordings kept on the recorders: what each camera recorded on a day, and play sessions
// that stream a recording from a chosen moment through go2rtc (like live video).
import { fail, ok, readJson, readParsed } from './http-utils.js';
import { formatClock } from '../recordings/clock.js';
import { parsePlaybackName, playbackStreamName } from '../recordings/playback-streams.js';
import {
  validateCalendarQuery, validatePlaybackControl, validateSearchQuery,
} from '../recordings/validate.js';
import { monthText } from '../recordings/calendar.js';
import { cameraFromBody, cameraFromQuery, recorderParam } from './resolvers.js';
import { BODY_CAMERA } from './body-camera.js';
import { allows, createSessionOwners, ownerKeyOf, playbackWindowOf, refOf } from './list-filter.js';

const ID = '(?<id>[a-f0-9]{8})';
/** A play session belongs to the session that opened it; others need exports.manage (spec §9.3). */
const sessionOrManage = (owners) => Object.freeze({
  orPerm: 'exports.manage',
  isOwner: ({ params, context }) => owners.has(params.stream, ownerKeyOf(context)),
});
/** The camera a play session is of (its stream name says), under the path's recorder. */
const playbackCamera = ({ params, context }) => {
  const parts = parsePlaybackName(params.stream);
  return parts && parts.nvrId === params.id ? refOf(context, parts.nvrId, parts.cameraNo) : null;
};
const TOO_OLD = 'Recordings from that time are outside your access.';
const DAY_SECS = 86_400;
export const NOT_AVAILABLE = "Recordings for this recorder aren't available yet.";
const NO_PLAYBACK = "Playing recordings from this recorder isn't available yet.";

/** An AbortSignal that fires when the browser goes away before the answer. */
function abortOnDisconnect(res) {
  const controller = new AbortController();
  res.on('close', () => { if (!res.writableFinished) controller.abort(); });
  return controller.signal;
}

const toSegment = ({ start, end, type }) => ({ start: formatClock(start), end: formatClock(end), type });

/**
 * @param {{ findNvr: (res: object, id: string) => object|null, service: object, media: object,
 *   playback: ReturnType<typeof import('../recordings/playback-streams.js').createPlaybackStreams>,
 *   sendIsapiError: (res: object, err: unknown) => void }} deps
 * @returns {import('./http-utils.js').Route[]}
 */
export function recordingRoutes({ findNvr, service, media, playback, sendIsapiError, owners = createSessionOwners() }) {
  const SESSION_OR_MANAGE = sessionOrManage(owners);

  /**
   * The search as asked, narrowed to what the principal may see (spec §9.3): only cameras with playback.view,
   * and the times within the playback window of the decision. Null when nothing is left to ask for.
   */
  function allowedSearch(context, nvr, value) {
    const window = playbackWindowOf(context, nvr.id);
    const from = window.from === null ? value.from : Math.max(value.from, window.from);
    const to = window.to === null ? value.to : Math.min(value.to, window.to);
    const cameraNos = value.cameraNos.filter((n) => allows(context, 'playback.view', nvr.id, n));
    return to > from && cameraNos.length ? { ...value, cameraNos, from, to } : null;
  }

  async function search({ res, params, url, context }) {
    const nvr = await findNvr(res, params.id);
    if (!nvr) return undefined;
    const query = validateSearchQuery(url.searchParams);
    if (query.error) return fail(res, 400, query.error, { code: 'VALIDATION' });
    try {
      const support = await service.recordingSupport(nvr);
      if (!support.search) return fail(res, 409, NOT_AVAILABLE, { code: 'NOT_SUPPORTED' });
      const asked = allowedSearch(context, nvr, query.value);
      const found = asked ? await service.searchRecordings(nvr, { ...asked, signal: abortOnDisconnect(res) }) : [];
      return ok(res, {
        from: formatClock(asked?.from ?? query.value.from),
        to: formatClock(asked?.to ?? query.value.to),
        playback: support.playback,
        cameras: found.map((c) => ({ cameraNo: c.cameraNo, truncated: c.truncated, segments: c.segments.map(toSegment) })),
      });
    } catch (err) {
      return sendIsapiError(res, err);
    }
  }

  /**
   * Which days of a month one camera has recordings on: { camera, month, days[], source, cached }.
   * `source` is "fast" (the recorder answered the month) or "fallback" (searched day by day).
   */
  async function calendar({ res, params, url, context }) {
    const nvr = await findNvr(res, params.id);
    if (!nvr) return undefined;
    const query = validateCalendarQuery(url.searchParams);
    if (query.error) return fail(res, 400, query.error, { code: 'VALIDATION' });
    try {
      const support = await service.recordingSupport(nvr);
      if (!support.search || !service.recordingCalendar) return fail(res, 409, NOT_AVAILABLE, { code: 'NOT_SUPPORTED' });
      const { cameraNo, year, month } = query.value;
      const answer = await service.recordingCalendar(nvr, { cameraNo, year, month, signal: abortOnDisconnect(res) });
      // Days wholly outside the playback window are left out (spec §9.3).
      const { from, to } = playbackWindowOf(context, nvr.id);
      const dayStart = (d) => Date.UTC(year, month - 1, d) / 1000;
      const days = answer.days.filter((d) => (from === null || dayStart(d) + DAY_SECS > from) && (to === null || dayStart(d) <= to));
      return ok(res, { camera: cameraNo, month: monthText(year, month), days, source: answer.source, cached: answer.cached });
    } catch (err) {
      return sendIsapiError(res, err);
    }
  }

  async function startPlayback({ req, res, params, context }) {
    const nvr = await findNvr(res, params.id);
    if (!nvr) return undefined;
    const request = await readParsed(req, BODY_CAMERA.playback.parse);
    if (request.error) return fail(res, 400, request.error, { code: 'VALIDATION' });
    const window = playbackWindowOf(context, nvr.id);
    if ((window.from !== null && request.value.start < window.from) || (window.to !== null && request.value.start > window.to)) {
      return fail(res, 403, TOO_OLD, { code: 'PLAYBACK_TOO_OLD' });
    }
    if (!media.status().running) return fail(res, 503, 'The video player server is off, so recordings cannot play.', { code: 'MEDIA_DOWN' });
    try {
      const { cameraNo, start, end } = request.value;
      // The sub stream (sync view of several cameras) only where the recorder kept it.
      const quality = request.value.quality === 'sub' && await service.playbackSubAvailable?.(nvr, cameraNo, start) ? 'sub' : 'main';
      const name = playbackStreamName(nvr.id, cameraNo, start);
      const source = await service.playbackSource(nvr, { ...request.value, quality, name });
      if (!source) return fail(res, 409, NO_PLAYBACK, { code: 'NOT_SUPPORTED' });
      // The H.264 copy is only started for a browser that cannot play the recorder's H.265.
      if (!(await playback.open(name, [source, `ffmpeg:${name}#video=h264`]))) {
        service.endPlayback?.(name);
        return fail(res, 503, 'The video player server did not take this recording. Try again in a moment.', { code: 'MEDIA_DOWN' });
      }
      owners.add(name, ownerKeyOf(context));
      const controls = Boolean((await service.recordingSupport(nvr)).controls);
      return ok(res, { stream: name, cameraNo, start: formatClock(start), end: formatClock(end), quality, controls, media: media.status() }, 201);
    } catch (err) {
      return sendIsapiError(res, err);
    }
  }

  /** Stops a play session; one that others opened too keeps playing for them. */
  async function stopPlayback({ res, params, context }) {
    const parts = parsePlaybackName(params.stream);
    if (!parts || parts.nvrId !== params.id) return fail(res, 404, 'That play session does not exist.', { code: 'NOT_FOUND' });
    const othersLeft = owners.drop(params.stream, ownerKeyOf(context));
    if (othersLeft && !allows(context, 'exports.manage', params.id)) return ok(res, { stream: params.stream, stopped: true });
    service.endPlayback?.(params.stream);
    return ok(res, { stream: params.stream, stopped: await playback.close(params.stream) });
  }

  /** Speed and pause of a play session that the recorder controls (CP Plus). */
  async function controlPlayback({ req, res, params }) {
    const nvr = await findNvr(res, params.id);
    if (!nvr) return undefined;
    const parts = parsePlaybackName(params.stream);
    if (!parts || parts.nvrId !== params.id) return fail(res, 404, 'That play session does not exist.', { code: 'NOT_FOUND' });
    const change = validatePlaybackControl(await readJson(req));
    if (change.error) return fail(res, 400, change.error, { code: 'VALIDATION' });
    const state = service.controlPlayback?.(nvr, params.stream, change.value) ?? null;
    if (state) return ok(res, { stream: params.stream, ...state });
    // No session to steer: closed already on a recorder that steers its playback, else the player does it.
    const steered = Boolean((await service.recordingSupport(nvr).catch(() => ({}))).controls);
    if (steered) return fail(res, 404, 'That play session has ended. Play the recording again.', { code: 'NOT_FOUND' });
    return fail(res, 409, "This recording's speed and pause are set in the player.", { code: 'NOT_SUPPORTED' });
  }

  /**
   * Where a play session the recorder steers (CP Plus) stopped, once it has: `stoppedEarly` when
   * the recorder ended it before the end asked for, `stoppedAt` the last moment it sent.
   */
  async function playbackStatus({ res, params }) {
    const nvr = await findNvr(res, params.id);
    if (!nvr) return undefined;
    const parts = parsePlaybackName(params.stream);
    const state = parts?.nvrId === params.id ? service.playbackStatus?.(nvr, params.stream) ?? null : null;
    if (!state) return fail(res, 404, 'That play session does not exist.', { code: 'NOT_FOUND' });
    const { stop } = state;
    return ok(res, {
      stream: params.stream, running: state.running, ended: state.ended, rate: state.rate,
      stoppedEarly: Boolean(stop?.early), stoppedAt: stop ? formatClock(stop.at) : null, stoppedRate: stop?.rate ?? null,
    });
  }

  async function support({ res, params }) {
    const nvr = await findNvr(res, params.id);
    if (!nvr) return undefined;
    const answer = await service.recordingSupport(nvr);
    return ok(res, { ...answer, message: answer.search ? (answer.playback ? '' : NO_PLAYBACK) : NOT_AVAILABLE });
  }

  return [
    { method: 'GET', pattern: new RegExp(`^/api/nvrs/${ID}/recordings/support$`), access: { perm: 'playback.view', resource: recorderParam('id') }, handler: support },
    { method: 'GET', pattern: new RegExp(`^/api/nvrs/${ID}/recordings$`), access: { perm: 'playback.view', resource: recorderParam('id'), filter: true }, handler: search },
    { method: 'GET', pattern: new RegExp(`^/api/nvrs/${ID}/recordings/calendar$`), access: { perm: 'playback.view', resource: cameraFromQuery('id', validateCalendarQuery) }, handler: calendar },
    { method: 'POST', pattern: new RegExp(`^/api/nvrs/${ID}/playback$`), access: { perm: 'playback.view', resource: cameraFromBody(BODY_CAMERA.playback) }, handler: startPlayback },
    { method: 'GET', pattern: new RegExp(`^/api/nvrs/${ID}/playback/(?<stream>[A-Za-z0-9_]{1,64})$`), access: { perm: 'playback.view', resource: playbackCamera, owner: SESSION_OR_MANAGE }, handler: playbackStatus },
    { method: 'DELETE', pattern: new RegExp(`^/api/nvrs/${ID}/playback/(?<stream>[A-Za-z0-9_]{1,64})$`), access: { perm: 'playback.view', resource: playbackCamera, owner: SESSION_OR_MANAGE }, handler: stopPlayback },
    { method: 'POST', pattern: new RegExp(`^/api/nvrs/${ID}/playback/(?<stream>[A-Za-z0-9_]{1,64})/control$`), access: { perm: 'playback.view', resource: playbackCamera, owner: SESSION_OR_MANAGE }, handler: controlPlayback },
  ];
}
