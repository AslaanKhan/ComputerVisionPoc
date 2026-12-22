// Calls the recordings routes (src/web/recording-routes.js). Paths are relative, so they
// resolve under the page's <base href> like the rest of the app.

const base = (id) => `api/nvrs/${encodeURIComponent(id)}`;

/** Calls the API and unwraps its { success, data, error } envelope (also used by ../clips-api.js). */
export async function call(method, url, body, { keepalive = false } = {}) {
  let res;
  try {
    res = await fetch(url, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
      keepalive,
    });
  } catch {
    throw Object.assign(new Error("This app's server isn't responding. Make sure it is running, then try again."), { code: 'OFFLINE' });
  }
  const json = await res.json().catch(() => null);
  if (!json?.success) {
    throw Object.assign(new Error(json?.error || `Something went wrong (code ${res.status}). Try again.`), { code: json?.code, status: res.status });
  }
  return json.data;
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
    /** Ends a play session; also works while the page is closing. */
    stop: (id, stream) => call('DELETE', `${base(id)}/playback/${encodeURIComponent(stream)}`, undefined, { keepalive: true }),
    /** Whether the server keeps timeline preview pictures: { enabled, everySecs, … }. */
    previews: () => call('GET', 'api/previews'),
    /** @returns {Promise<{ id: string, name: string }[]>} */
    recorders: () => (appApi.listNvrs ? appApi.listNvrs() : call('GET', 'api/nvrs')),
    cameras: async (id) => {
      const data = appApi.cameras ? await appApi.cameras(id) : await call('GET', `${base(id)}/cameras`);
      return data.cameras ?? [];
    },
  });
}
