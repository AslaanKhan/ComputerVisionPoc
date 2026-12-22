// Calls the bookmark routes (src/web/bookmark-routes.js) and the evidence pack routes
// (src/web/evidence-routes.js). Paths are relative, so they resolve under the page's <base href>.
import { call } from './rec-api.js';

const bookmark = (id) => `api/bookmarks/${encodeURIComponent(id)}`;
const pack = (id) => `api/evidence/${encodeURIComponent(id)}`;

export const bookmarkApi = Object.freeze({
  /**
   * @param {{ nvrId?: string, cameraNo?: number, from?: string, to?: string }} [q]  times "YYYY-MM-DDTHH:MM:SS"
   * @returns {Promise<{ bookmarks: object[] }>}
   */
  list: (q = {}) => {
    const params = new URLSearchParams();
    if (q.nvrId) params.set('nvr', q.nvrId);
    if (Number.isInteger(q.cameraNo)) params.set('camera', String(q.cameraNo));
    if (q.from) params.set('from', q.from);
    if (q.to) params.set('to', q.to);
    const query = params.toString();
    return call('GET', `api/bookmarks${query ? `?${query}` : ''}`);
  },
  /** @param {{ nvrId: string, cameraNo: number, start: string, end: string|null, note: string }} b */
  create: (b) => call('POST', 'api/bookmarks', b),
  /** @param {string} id @param {{ start?: string, end?: string|null, note?: string }} patch */
  update: (id, patch) => call('PUT', bookmark(id), patch),
  remove: (id) => call('DELETE', bookmark(id)),
});

export const evidenceApi = Object.freeze({
  /** @returns {Promise<{ available: boolean, reason: string, watermark: boolean, packs: object[] }>} */
  list: () => call('GET', 'api/evidence'),
  /** @param {string} clipId @param {{ watermark: boolean, exportedBy: string, cameraName: string }} details */
  create: (clipId, details) => call('POST', `api/clips/${encodeURIComponent(clipId)}/evidence`, details),
  remove: (id) => call('DELETE', pack(id)),
  /** Where the browser downloads a finished pack from. */
  fileUrl: (id) => `${pack(id)}/file`,
});
