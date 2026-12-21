// Recordings kept on the recorders: what each camera recorded on a day, and play sessions
// that stream a recording from a chosen moment through go2rtc (like live video).
import { fail, ok, readJson } from './http-utils.js';
import { formatClock } from '../recordings/clock.js';
import { parsePlaybackName, playbackStreamName } from '../recordings/playback-streams.js';
import { validatePlaybackRequest, validateSearchQuery } from '../recordings/validate.js';

const ID = '(?<id>[a-f0-9]{8})';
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
export function recordingRoutes({ findNvr, service, media, playback, sendIsapiError }) {
  async function search({ res, params, url }) {
    const nvr = findNvr(res, params.id);
    if (!nvr) return undefined;
    const query = validateSearchQuery(url.searchParams);
    if (query.error) return fail(res, 400, query.error, { code: 'VALIDATION' });
    try {
      const support = await service.recordingSupport(nvr);
      if (!support.search) return fail(res, 409, NOT_AVAILABLE, { code: 'NOT_SUPPORTED' });
      const found = await service.searchRecordings(nvr, { ...query.value, signal: abortOnDisconnect(res) });
      return ok(res, {
        from: formatClock(query.value.from),
        to: formatClock(query.value.to),
        playback: support.playback,
        cameras: found.map((c) => ({ cameraNo: c.cameraNo, truncated: c.truncated, segments: c.segments.map(toSegment) })),
      });
    } catch (err) {
      return sendIsapiError(res, err);
    }
  }

  async function startPlayback({ req, res, params }) {
    const nvr = findNvr(res, params.id);
    if (!nvr) return undefined;
    const request = validatePlaybackRequest(await readJson(req));
    if (request.error) return fail(res, 400, request.error, { code: 'VALIDATION' });
    if (!media.status().running) return fail(res, 503, 'The video player server is off, so recordings cannot play.', { code: 'MEDIA_DOWN' });
    try {
      const { cameraNo, start, end } = request.value;
      // The sub stream (sync view of several cameras) only where the recorder kept it.
      const quality = request.value.quality === 'sub' && await service.playbackSubAvailable?.(nvr, cameraNo, start) ? 'sub' : 'main';
      const source = await service.playbackSource(nvr, { ...request.value, quality });
      if (!source) return fail(res, 409, NO_PLAYBACK, { code: 'NOT_SUPPORTED' });
      const name = playbackStreamName(nvr.id, cameraNo, start);
      // The H.264 copy is only started for a browser that cannot play the recorder's H.265.
      if (!(await playback.open(name, [source, `ffmpeg:${name}#video=h264`]))) {
        return fail(res, 503, 'The video player server did not take this recording. Try again in a moment.', { code: 'MEDIA_DOWN' });
      }
      return ok(res, { stream: name, cameraNo, start: formatClock(start), end: formatClock(end), quality, media: media.status() }, 201);
    } catch (err) {
      return sendIsapiError(res, err);
    }
  }

  async function stopPlayback({ res, params }) {
    const parts = parsePlaybackName(params.stream);
    if (!parts || parts.nvrId !== params.id) return fail(res, 404, 'That play session does not exist.', { code: 'NOT_FOUND' });
    return ok(res, { stream: params.stream, stopped: await playback.close(params.stream) });
  }

  async function support({ res, params }) {
    const nvr = findNvr(res, params.id);
    if (!nvr) return undefined;
    const answer = await service.recordingSupport(nvr);
    return ok(res, { ...answer, message: answer.search ? (answer.playback ? '' : NO_PLAYBACK) : NOT_AVAILABLE });
  }

  return [
    { method: 'GET', pattern: new RegExp(`^/api/nvrs/${ID}/recordings/support$`), handler: support },
    { method: 'GET', pattern: new RegExp(`^/api/nvrs/${ID}/recordings$`), handler: search },
    { method: 'POST', pattern: new RegExp(`^/api/nvrs/${ID}/playback$`), handler: startPlayback },
    { method: 'DELETE', pattern: new RegExp(`^/api/nvrs/${ID}/playback/(?<stream>[A-Za-z0-9_]{1,64})$`), handler: stopPlayback },
  ];
}
