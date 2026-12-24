// The app's whole route table, in the order the router tries it. Kept apart from app.js so tests can
// check every route's access declaration (spec §9.1, §9.3) without starting a server.
import { fail } from './http-utils.js';
import { buildRoutes } from './routes.js';
import { clipRoutes } from './clip-routes.js';
import { liveRoutes } from './live-routes.js';
import { previewRoutes } from './preview-routes.js';
import { settingsChangeRoutes } from './settings-change-routes.js';
import { alertRoutes } from './alert-routes.js';
import { angleRoutes } from './angle-routes.js';
import { bookmarkRoutes } from './bookmark-routes.js';
import { evidenceRoutes } from './evidence-routes.js';
import { tourRoutes } from './tour-routes.js';
import { certificateRoutes } from './certificate-routes.js';
import { localSearchRoutes } from './local-search-routes.js';
import { serverLinkRoutes } from './server-link-routes.js';
import { desktopRoutes } from './desktop-routes.js';
import { createReachabilityLog } from '../reachability.js';
import { createRecorderLifecycle } from '../recorder-lifecycle.js';
import { allowLoopbackRecorders } from '../recorder-address.js';

/**
 * Builds every route. Optional parts (views, clips, tours, alerts…) still get their routes; each
 * route says it is not set up when its part is missing.
 * @param {{ store: object, service: object, media: object, views?: object, autoConnectPort?: number,
 *   isupPort?: number, logger?: object, playback: object, ensureStream: Function, rpcConsole?: boolean,
 *   lab?: boolean, phoneLinks?: () => unknown[], settingsChanges?: object|null, alerts?: object|null,
 *   allowLocalRecorders?: boolean, clips?: object|null, clipMaxSecs?: number, exportNotes?: object|null,
 *   evidence?: object|null, bookmarks?: object|null, tours?: object|null, previews?: object|null,
 *   live: { stats: object, keeper: object|null }, warmSecs?: number, meter?: object|null, reachability?: object }} deps
 *   meter: the plan's export minutes and storage for saved video (Postgres; src/tenancy/usage-meter.js);
 *   reachability: what each recorder's last health check found (shared with the fleet view's status);
 *   whoIs: a signed-in user's name and email, for an evidence pack's "Exported by" (null with sign-in off)
 * @returns {import('./http-utils.js').Route[]}
 */
export function appRoutes({
  store, service, media, views, autoConnectPort = 0, isupPort = 0, logger, playback, ensureStream,
  rpcConsole = false, lab = false, phoneLinks = () => [], settingsChanges = null, alerts = null,
  allowLocalRecorders = allowLoopbackRecorders(), clips = null, clipMaxSecs, exportNotes = null,
  evidence = null, bookmarks = null, tours = null, previews = null, live, warmSecs = 0, playbackOwners = undefined, meter = null,
  reachability = createReachabilityLog({ logger }), whoIs = null, blockPrivateTargets = undefined,
  localRecorders = true, localSearch = null, serverLink = null, desktopRelease = null, kept = null, streamSeats = undefined, cameraAngles = null,
}) {
  const findNvr = async (res, id) => {
    const nvr = await store.get(id);
    if (!nvr) fail(res, 404, 'Recorder not found.', { code: 'NOT_FOUND' });
    return nvr;
  };
  return [
    ...buildRoutes({
      store, service, media, views, autoConnectPort, isupPort, reachability, playback, rpcConsole, lab, phoneLinks, localRecorders,
      lifecycle: createRecorderLifecycle({ settingsChanges, alerts, serverLink, cameraAngles }), allowLocalRecorders, playbackOwners, blockPrivateTargets,
      kept, streamSeats, logger,
    }),
    ...clipRoutes({ store, service, clips, ensureStream, playback, clipMaxSecs, notes: exportNotes, meter }),
    ...evidenceRoutes({ store, packs: evidence, whoIs }),
    ...bookmarkRoutes({ store, bookmarks }),
    ...angleRoutes({ findNvr, angles: cameraAngles }),
    ...certificateRoutes({ store, service }),
    ...serverLinkRoutes({ store, serverLink }),
    ...localSearchRoutes({ localSearch }),
    ...desktopRoutes({ release: desktopRelease }),
    ...tourRoutes({ tours, views, store }),
    ...liveRoutes({ store, stats: live.stats, keeper: live.keeper, warmSecs: live.keeper ? warmSecs : 0 }),
    ...previewRoutes({ findNvr, previews }),
    ...alertRoutes({ store, alerts }),
    ...settingsChangeRoutes({
      store, changes: settingsChanges,
      cameraNos: async (nvr) => (await service.listCameras(nvr)).map((c) => c.cameraNo).filter(Number.isInteger),
    }),
  ];
}
