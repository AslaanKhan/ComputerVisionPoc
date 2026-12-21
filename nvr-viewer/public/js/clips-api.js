// Calls the saved-video routes (src/web/clip-routes.js): clips recorded from live tiles and
// recordings exported to MP4. Paths are relative, so they resolve under the page's <base href>.
import { call } from './recordings/rec-api.js';

const clip = (id) => `api/clips/${encodeURIComponent(id)}`;

export const clipsApi = Object.freeze({
  /** @returns {Promise<{ available: boolean, reason: string, maxClipSecs?: number, maxExportSecs?: number, clips: object[] }>} */
  list: () => call('GET', 'api/clips'),
  /** Starts recording what a live tile shows. */
  startLive: (nvrId, streamId) => call('POST', `api/nvrs/${encodeURIComponent(nvrId)}/clips`, { streamId: String(streamId) }),
  /** Saves part of a recording (times on the recorder's clock, "YYYY-MM-DDTHH:MM:SS"). */
  startExport: (nvrId, cameraNo, start, end) => call('POST', `api/nvrs/${encodeURIComponent(nvrId)}/exports`, { camera: cameraNo, start, end }),
  status: (id) => call('GET', clip(id)),
  stop: (id) => call('POST', `${clip(id)}/stop`, {}),
  remove: (id) => call('DELETE', clip(id)),
  /** Where the browser plays a saved video from (with byte ranges, so it can seek). */
  fileUrl: (id) => `${clip(id)}/file`,
  /** The same file, saved as a download. */
  downloadUrl: (id) => `${clip(id)}/file?download=1`,
});

/** "1:05" or "1:02:03" for a number of seconds. @param {number} secs @returns {string} */
export function clipDuration(secs) {
  const s = Math.max(0, Math.floor(Number(secs) || 0));
  const two = (n) => String(n).padStart(2, '0');
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h ? `${h}:${two(m)}:${two(s % 60)}` : `${m}:${two(s % 60)}`;
}

/** Saves a finished video through the browser's download. @param {string} id */
export function downloadClip(id) {
  const link = document.createElement('a');
  link.href = clipsApi.downloadUrl(id);
  link.download = '';
  document.body.append(link);
  link.click();
  link.remove();
}
