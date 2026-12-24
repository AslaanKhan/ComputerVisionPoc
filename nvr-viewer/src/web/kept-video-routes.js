// A camera's recording as one MP4 that keeps coming (src/kept): the page's own player reads it as fast
// as it needs and does speed, pause and short skips by itself. Judged like a play session: playback.view
// on the camera, its playback window, the org's streams at once, and again every 30 s while it runs.
import { pipeline } from 'node:stream/promises';
import { fail } from './http-utils.js';
import { formatClock } from '../recordings/clock.js';
import { validateVideoQuery } from '../recordings/validate.js';
import { cameraFromQuery } from './resolvers.js';
import { playbackWindowOf } from './list-filter.js';
import { createStreamSeats } from './stream-seats.js';
import { RECHECK_MS } from './media-access.js';

const ID = '(?<id>[a-f0-9]{8})';
const NO_PICTURE = "The recorder's video for this moment could not be read. Try another moment.";

/** Resolves once `video` has something to send; throws when it ended without. */
async function firstPicture(video) {
  const problem = await new Promise((resolve) => {
    video.output.once('readable', () => resolve(video.output.readableLength ? '' : null));
    video.done.then((text) => resolve(text || null));
  });
  if (problem !== '' && !video.output.readableLength) throw Object.assign(new Error(problem ?? 'no picture'), { isEmpty: true });
}

/**
 * @param {{ findNvr: (res: object, id: string) => Promise<object|null>, service: object,
 *   kept: Awaited<ReturnType<typeof import('../kept/index.js').createKeptRecordings>>|null,
 *   seats?: ReturnType<typeof createStreamSeats>, logger?: object, sendIsapiError: (res: object, err: unknown) => void }} deps
 * @returns {import('./http-utils.js').Route[]}
 */
export function keptVideoRoutes({ findNvr, service, kept, seats = createStreamSeats(), logger = null, sendIsapiError }) {
  /** Ends the answer once the sign-in or the right to this camera is gone. */
  function watch(context, res) {
    if (!context.recheck) return () => undefined;
    const timer = setInterval(async () => {
      if (!(await context.recheck().catch(() => null))) res.destroy();
    }, RECHECK_MS);
    return () => clearInterval(timer);
  }

  async function send({ res, context, nvr, ask }) {
    const gone = new AbortController();
    res.on('close', () => gone.abort());
    const unwatch = watch(context, res);
    let video = null;
    try {
      video = await kept.open({ ...ask, signal: gone.signal });
      gone.signal.addEventListener('abort', video.stop);
      if (gone.signal.aborted) { video.stop(); return; }
      await firstPicture(video);
      res.writeHead(200, {
        'Content-Type': 'video/mp4', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no',
        'X-Video-Start': `${formatClock(Math.floor(video.start))}.${String(Math.floor((video.start % 1) * 1000)).padStart(3, '0')}`,
      });
      await pipeline(video.output, res);
    } catch (err) {
      if (gone.signal.aborted || res.headersSent) return;
      if (err.code === 'NO_CONVERT') { fail(res, 503, err.message, { code: err.code }); return; }
      if (!err.isEmpty) { sendIsapiError(res, err); return; }
      logger?.warn(`Kept recordings: ${nvr.name ?? nvr.id} gave no playable video: ${err.message}`);
      fail(res, 502, NO_PICTURE, { code: 'BAD_RESPONSE' });
    } finally {
      unwatch();
      video?.stop();
    }
  }

  async function video({ res, params, url, context }) {
    const nvr = await findNvr(res, params.id);
    if (!nvr) return undefined;
    const query = validateVideoQuery(url.searchParams);
    if (query.error) return fail(res, 400, query.error, { code: 'VALIDATION' });
    const { cameraNo, from, to, isConverted } = query.value;
    const source = kept ? await service.keptSource?.(nvr, cameraNo) : null;
    if (!source) return fail(res, 409, "This recorder's recordings play in the simple player.", { code: 'NOT_SUPPORTED' });
    const window = playbackWindowOf(context, nvr.id);
    if ((window.from !== null && from < window.from) || (window.to !== null && from >= window.to)) {
      return fail(res, 403, 'Recordings from that time are outside your access.', { code: 'PLAYBACK_TOO_OLD' });
    }
    if (seats.isFull(context)) return fail(res, 429, 'Your organisation is already watching as many videos as its plan allows. Close one to watch another.', { code: 'BUSY' });
    const free = seats.take(context);
    try {
      await send({ res, context, nvr, ask: { source, from, to, isConverted, until: window.to, isStrict: window.from !== null } });
    } finally {
      free();
    }
    return undefined;
  }

  return [
    { method: 'GET', pattern: new RegExp(`^/api/nvrs/${ID}/recordings/video$`), access: { perm: 'playback.view', resource: cameraFromQuery('id', validateVideoQuery) }, handler: video },
  ];
}
