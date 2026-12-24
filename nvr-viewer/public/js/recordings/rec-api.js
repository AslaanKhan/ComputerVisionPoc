// Calls the recordings routes (src/web/recording-routes.js). Paths are relative, so they
// resolve under the page's <base href> like the rest of the app.

import { envelopeError, request } from '../api.js';
import { parseClock } from './clock.js';

const base = (id) => `api/nvrs/${encodeURIComponent(id)}`;

/**
 * Calls the API and unwraps its { success, data, error } envelope (also used by ../clips-api.js):
 * the app's own request function, so sign-in and step-up are handled as everywhere else.
 */
export function call(method, url, body, { keepalive = false } = {}) {
  return request(method, url, body, { keepalive });
}

/**
 * @param {{ cameras?: (id: string) => Promise<{ cameras: object[] }> }} [appApi]  the app's own api
 *   object, used for the camera list when given
 */
export function createRecordingsApi(appApi = {}) {
  return Object.freeze({
    /** @returns {Promise<{ search: boolean, playback: boolean, message: string }>} */
    support: (id) => call('GET', `${base(id)}/recordings/support`),
    /** @param {string} id @param {number[]} cameraNos @param {string} from @param {string} to */
    search: (id, cameraNos, from, to) => {
      const q = new URLSearchParams({ camera: cameraNos.join(','), from, to });
      return call('GET', `${base(id)}/recordings?${q}`);
    },
    /**
     * Which days of a month one camera has recordings on.
     * @param {string} id @param {number} cameraNo @param {string} month "YYYY-MM"
     * @returns {Promise<{ camera: number, month: string, days: number[], source: 'fast'|'fallback', cached: boolean }>}
     */
    calendar: (id, cameraNo, month) => {
      const q = new URLSearchParams({ camera: String(cameraNo), month });
      return call('GET', `${base(id)}/recordings/calendar?${q}`);
    },
    /**
     * @param {'main'|'sub'} [quality]  'sub' asks for the small recording where the recorder keeps one
     * @returns {Promise<{ stream: string, start: string, end: string, quality: 'main'|'sub', media: { url: string } }>}
     */
    play: (id, cameraNo, start, quality) => call('POST', `${base(id)}/playback`, quality ? { camera: cameraNo, start, quality } : { camera: cameraNo, start }),
    /**
     * Speed or pause of a play session the recorder steers (answered with `controls`: CP Plus).
     * @param {string} id @param {string} stream @param {{ speed?: number, paused?: boolean }} change
     */
    control: (id, stream, change) => call('POST', `${base(id)}/playback/${encodeURIComponent(stream)}/control`, change),
    /**
     * Where the recorder stopped a play session it steers (CP Plus), once it has.
     * @returns {Promise<{ stream: string, running: boolean, ended: boolean, rate: number,
     *   stoppedEarly: boolean, stoppedAt: string|null, stoppedRate: number|null }>}
     */
    playStatus: (id, stream) => call('GET', `${base(id)}/playback/${encodeURIComponent(stream)}`),
    /**
     * A camera's recording as one MP4 that keeps coming, for the page's own player.
     * @param {string} id @param {number} cameraNo @param {string} from @param {AbortSignal} signal
     * @param {boolean} [isConverted]  as H.264, where this browser cannot play the camera's own video
     * @returns {Promise<{ start: number, body: ReadableStream<Uint8Array> }>} start: its first picture's clock second
     */
    video: async (id, cameraNo, from, signal, isConverted = false) => {
      const res = await fetch(`${base(id)}/recordings/video?${new URLSearchParams({ camera: String(cameraNo), from, ...(isConverted ? { as: 'h264' } : {}) })}`, { signal });
      if (!res.ok || !res.body) throw envelopeError(res, await res.json().catch(() => null));
      const [clock, part] = String(res.headers.get('X-Video-Start') ?? '').split('.');
      return { start: (parseClock(clock) ?? parseClock(from)) + Number(`0.${part || 0}`), body: res.body };
    },
    /** Ends a play session; also works while the page is closing. */
    stop: (id, stream) => call('DELETE', `${base(id)}/playback/${encodeURIComponent(stream)}`, undefined, { keepalive: true }),
    /** Which cameras see the same place: { pairs: [[4, 13], …] }. */
    angles: (id) => call('GET', `${base(id)}/angles`),
    saveAngles: (id, pairs) => call('PUT', `${base(id)}/angles`, { pairs }),
    /** Whether the server keeps timeline preview pictures: { enabled, everySecs, … }. */
    previews: () => call('GET', 'api/previews'),
    /** @returns {Promise<{ id: string, name: string }[]>} */
    recorders: () => (appApi.listNvrs ? appApi.listNvrs() : call('GET', 'api/nvrs')),
    cameras: async (id) => {
      const data = appApi.cameras ? await appApi.cameras(id) : await call('GET', `${base(id)}/cameras`);
      return (data.cameras ?? []).filter((c) => c.mayPlay !== false); // some may be given live only
    },
  });
}
