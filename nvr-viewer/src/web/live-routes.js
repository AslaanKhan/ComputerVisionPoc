import { fail, ok, readParsed } from './http-utils.js';
import { createRtcPresence } from '../media/rtc-presence.js';
import { BODY_CAMERA } from './body-camera.js';
import { PLATFORM, cameraFromBody } from './resolvers.js';

const NAME_PARTS_RE = /^nvr_(?<id>[a-f0-9]{8})_(?<cameraNo>\d{1,3})(?<type>\d{2})$/;
const QUALITY = Object.freeze({ '01': 'main', '02': 'sub' });

/** A stream name in words: which recorder, camera and quality. */
async function describe(store, stream) {
  const parts = NAME_PARTS_RE.exec(stream)?.groups;
  if (!parts) return {};
  return {
    recorder: (await store.get(parts.id))?.name ?? null,
    cameraNo: Number(parts.cameraNo),
    quality: QUALITY[parts.type] ?? `stream ${Number(parts.type)}`,
  };
}

/**
 * Live start times (technical tools): GET reads them, POST takes a browser's own numbers.
 * POST /api/live-presence: a low-delay (WebRTC) tile still watching, for the warm keeper
 * (media/rtc-presence.js); `presence` is made from the keeper unless given.
 * @param {{ store: { get: (id: string) => object|null },
 *   stats: ReturnType<typeof import('../media/live-stats.js').createLiveStats>,
 *   keeper?: { status: () => { stream: string }[] }|null, warmSecs?: number,
 *   presence?: ReturnType<typeof createRtcPresence>|null }} deps
 * @returns {import('./http-utils.js').Route[]}
 */
export function liveRoutes({ store, stats, keeper = null, warmSecs = 0, presence = keeper ? createRtcPresence({ keeper }) : null }) {
  return [
    {
      method: 'GET', pattern: /^\/api\/live-stats$/,
      access: { perm: 'platform.diagnostics', resource: PLATFORM },
      handler: async ({ res }) => ok(res, {
        streams: await Promise.all(stats.summary().map(async (row) => ({ ...row, ...(await describe(store, row.stream)) }))),
        warm: { holdSecs: warmSecs, held: keeper ? keeper.status().map((h) => h.stream) : [] },
      }),
    },
    {
      method: 'POST', pattern: /^\/api\/live-stats$/,
      access: { perm: 'live.view', resource: cameraFromBody(BODY_CAMERA.liveReport), write: false }, // telemetry in memory
      handler: async ({ req, res }) => {
        const result = await readParsed(req, BODY_CAMERA.liveReport.parse);
        if (result.error) return fail(res, 400, result.error, { code: 'VALIDATION' });
        const id = NAME_PARTS_RE.exec(result.value.stream)?.groups.id;
        if (!id || !(await store.get(id))) return fail(res, 404, 'Recorder not found.', { code: 'NOT_FOUND' });
        stats.report(result.value.stream, result.value);
        return ok(res, { recorded: true });
      },
    },
    {
      method: 'POST', pattern: /^\/api\/live-presence$/,
      access: { perm: 'live.lowLatency', resource: cameraFromBody(BODY_CAMERA.presence), write: false }, // presence in memory
      handler: async ({ req, res }) => {
        const result = await readParsed(req, BODY_CAMERA.presence.parse);
        if (result.error) return fail(res, 400, result.error, { code: 'VALIDATION' });
        const { stream, viewer, watching } = result.value;
        const id = NAME_PARTS_RE.exec(stream)?.groups.id;
        if (!id || !(await store.get(id))) return fail(res, 404, 'Recorder not found.', { code: 'NOT_FOUND' });
        if (presence && !presence.beat(stream, viewer, watching)) return fail(res, 429, 'Too many low-delay viewers.', { code: 'BUSY' });
        return ok(res, { counted: Boolean(presence) });
      },
    },
  ];
}
