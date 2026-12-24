import { createIsapiClient, IsapiError } from './isapi/client.js';
import { formatHost } from './http/host.js';
import { hikvisionDriver } from './drivers/hikvision.js';
import { dahuaDriver } from './drivers/dahua.js';
import { cpplusDriver } from './drivers/cpplus.js';
import { NO_PTZ, PTZ_DRIVERS } from './drivers/ptz.js';
import { assertAllowed, settingsFeatures, settingsWriteAccess } from './drivers/observed-commands.js';
import { createCpplusManager } from './cpplus/manager.js';
import { createIsupGateway } from './isup/gateway.js';
import { DEFAULT_TIMEOUT_MS } from './config.js';
import { createAutoTester, detectWeb, testWith } from './detect/auto.js';
import { fingerprintWeb, probePort } from './detect/probe.js';
import { hasSubRecording, playbackRtspPath, searchRecordings } from './drivers/hikvision-recordings.js';
import { compactClock } from './recordings/clock.js';
import { cpplusEvents, hikvisionEvents } from './events/search.js';
import { readHikvisionCameraSettings, readHikvisionHealth } from './drivers/hikvision-health.js';
import { readCpplusCameraSettings, readCpplusHealth } from './drivers/cpplus-health.js';
import { searchCpplusRecordings } from './cpplus/media-find.js';
import { cpplusDayHasRecording, queryMonthDays } from './cpplus/record-month.js';
import { hikvisionDayHasRecording, hikvisionMonthDays } from './drivers/hikvision-calendar.js';
import { createRecordingCalendar } from './recordings/calendar.js';
import { createClockBook, downloadOrigin, gatewayOrigin } from './kept/origins.js';

/** HTTP platforms tried in order when the brand is "auto". */
export const DRIVERS = Object.freeze({ hikvision: hikvisionDriver, dahua: dahuaDriver });
/** How long a "has the sub stream been recorded" answer is trusted, and how far after start it looks. */
const SUB_CHECK_KEEP_MS = 10 * 60_000;
const SUB_CHECK_SECS = 120;
/** A Hikvision starts a recording at the first keyframe from the moment asked: asked this much earlier, the one before it comes too. */
const KEYFRAME_LEAD_SECS = 4;
/** "cpplus" (private protocol over TCP+TLS) is tried by "auto" only when the web checks find nothing. */
export const VENDORS = Object.freeze(['auto', ...Object.keys(DRIVERS), 'cpplus']);
const isCpplus = (nvr) => nvr.vendor === 'cpplus';
/** Vendors a Recorder ID can mean an ISUP (Hikvision platform access) connection for. */
const ISUP_VENDORS = new Set(['hikvision', 'auto']);

/**
 * Name the media server uses for one stream.
 * @param {string} nvrId @param {string} streamId @returns {string}
 */
export function streamName(nvrId, streamId) {
  return `nvr_${nvrId}_${streamId}`;
}

/** Refused before the recorder is asked: an empty password would count there as a wrong one. */
function assertHasPassword(nvr) {
  if (nvr.needsPassword) throw new IsapiError('AUTH_FAILED', "This PC can no longer read this recorder's password. Choose Edit and type it again.");
}

/**
 * RTSP URL for one stream on a given platform.
 * @param {{ host: string, rtspPort: number, username: string, password: string }} nvr
 * @param {string} streamId  e.g. "101"
 * @param {{ rtspPath: (id: string) => string }} [driver]
 * @returns {string}
 */
export function buildRtspUrl(nvr, streamId, driver = hikvisionDriver) {
  assertHasPassword(nvr);
  const auth = `${encodeURIComponent(nvr.username)}:${encodeURIComponent(nvr.password)}`;
  return `rtsp://${auth}@${formatHost(nvr.host)}:${nvr.rtspPort}${driver.rtspPath(streamId)}`;
}

/**
 * @param {{ clientFactory?: typeof createIsapiClient, timeoutMs?: number,
 *   cpplus?: ReturnType<typeof createCpplusManager>, probe?: typeof probePort,
 *   fingerprint?: typeof fingerprintWeb, isup?: ReturnType<typeof createIsupGateway> }} [options]
 *   cpplus/probe/fingerprint/isup are injectable for tests; `isup` is the ISUP gateway (off when not configured)
 * @param {ReturnType<typeof import('./cpplus/live-video.js').createCpplusVideo>|null} [options.cpplusVideo]
 *   CP Plus live video over the private protocol; null (the default) keeps RTSP
 * @param {ReturnType<typeof import('./cpplus/playback-sessions.js').createPlaybackSessions>|null} [options.cpplusPlayback]
 *   CP Plus recordings played back over the private protocol (NVR_APP_CPPLUS_PLAYBACK=1); null = off
 */
export function createNvrService({
  clientFactory = createIsapiClient, timeoutMs = DEFAULT_TIMEOUT_MS,
  cpplus = createCpplusManager({ timeoutMs }), probe = probePort, fingerprint = fingerprintWeb,
  isup = createIsupGateway(), cpplusVideo = null, cpplusPlayback = null,
  calendar = createRecordingCalendar(),
} = {}) {
  /** CP Plus video over the private protocol (NVR_APP_CPPLUS_VIDEO), for recorders it serves. */
  const privateVideo = (nvr) => Boolean(cpplusVideo?.ready && cpplusVideo.servesRecorder(nvr));
  /** CP Plus recordings can be played (and saved) only over the private protocol's video. */
  const privatePlayback = (nvr) => Boolean(cpplusPlayback && privateVideo(nvr));
  const clients = new Map();
  const detected = new Map(); // nvr id -> driver, for recorders saved with brand "auto"
  const isupClients = new Map(); // nvr id -> { version, client }
  const audioStreams = new Map(); // "nvrId:streamId" -> whether the stream carries sound
  const clockBooks = new Map(); // nvr id -> what its video clock means (kept/origins.js)
  const subRecordings = new Map(); // "nvrId:camera:hour" -> { at, found }: sub-stream recordings seen

  /**
   * How a recorder is reached: its own address ("http"), a CP Plus session ("cpplus"),
   * or, for a Hikvision recorder at another site, the ISUP gateway ("isup").
   * @param {object} nvr @returns {'http'|'cpplus'|'isup'}
   */
  const routeOf = (nvr) => {
    if (isCpplus(nvr)) return 'cpplus';
    // A recorder with an address is dialed directly, as before.
    if (!nvr.registrationId || nvr.host || !ISUP_VENDORS.has(nvr.vendor)) return 'http';
    if (nvr.vendor === 'auto') {
      // Added "at another site" without a brand: a CP Plus that has dialed in keeps its
      // own session; with no ISUP gateway it can only be a CP Plus.
      return cpplus.registeredSession(nvr.registrationId) || !isup.enabled ? 'cpplus' : 'isup';
    }
    return isup.enabled ? 'isup' : 'http';
  };

  const isupClientFor = (nvr) => {
    const cached = nvr.id ? isupClients.get(nvr.id) : null;
    if (cached && cached.version === nvr.updatedAt) return cached.client;
    const client = isup.clientFor(nvr.registrationId, { timeoutMs });
    if (nvr.id) isupClients.set(nvr.id, { version: nvr.updatedAt, client });
    return client;
  };

  const clientFor = (nvr) => {
    const cached = nvr.id ? clients.get(nvr.id) : null;
    if (cached && cached.version === nvr.updatedAt) return cached.client;
    const client = clientFactory({ ...nvr, timeoutMs });
    if (nvr.id) clients.set(nvr.id, { version: nvr.updatedAt, client });
    return client;
  };

  const testAuto = createAutoTester({
    webDrivers: Object.values(DRIVERS), cpplusDriver, clientFor, cpplus, probe, fingerprint,
    isup: isup.enabled
      ? { isConnected: isup.isConnected, driver: hikvisionDriver, clientFor: isupClientFor }
      : null,
  });

  async function driverFor(nvr, client) {
    if (DRIVERS[nvr.vendor]) return DRIVERS[nvr.vendor];
    const known = nvr.id ? detected.get(nvr.id) : null;
    if (known && known.version === nvr.updatedAt) return known.driver;
    const { driver } = await detectWeb(client, Object.values(DRIVERS), nvr.host);
    if (nvr.id) detected.set(nvr.id, { version: nvr.updatedAt, driver });
    return driver;
  }

  const withDriver = async (nvr, task) => {
    assertHasPassword(nvr);
    const route = routeOf(nvr);
    if (route === 'cpplus') return task(cpplusDriver, await cpplus.acquire(nvr));
    if (route === 'isup') return task(hikvisionDriver, isupClientFor(nvr));
    const client = clientFor(nvr);
    return task(await driverFor(nvr, client), client);
  };

  /**
   * A write that may be switched off for CP Plus (observed-commands.js): refused before any
   * session is opened, and checked again against the driver that would carry it.
   */
  const withWrite = async (nvr, features, task) => {
    if (routeOf(nvr) === 'cpplus') assertAllowed(cpplusDriver.id, features);
    return withDriver(nvr, (driver, client) => {
      assertAllowed(driver.id, features);
      return task(driver, client);
    });
  };

  /** The driver without opening a session/client, for static lookups (e.g. the RTSP path). */
  const driverOnly = async (nvr) => {
    assertHasPassword(nvr);
    const route = routeOf(nvr);
    if (route === 'cpplus') return cpplusDriver;
    return route === 'isup' ? hikvisionDriver : driverFor(nvr, clientFor(nvr));
  };

  return Object.freeze({
    /**
     * Logs in and identifies the recorder.
     * @param {object} nvr @returns {Promise<object>} device info plus `vendor`
     */
    async testConnection(nvr) {
      if (nvr.vendor === 'auto') return testAuto(nvr);
      if (routeOf(nvr) === 'isup') return testWith(hikvisionDriver, isupClientFor(nvr));
      if (isCpplus(nvr)) {
        // If the recorder has already dialed in via Auto Connect, test over that session
        // (works for remote recorders we cannot dial directly); otherwise dial it once.
        const registered = nvr.registrationId ? cpplus.registeredSession(nvr.registrationId) : null;
        if (registered) return testWith(cpplusDriver, registered);
        const session = await cpplus.openOnce(nvr);
        try { return await testWith(cpplusDriver, session); }
        finally { session.close(); }
      }
      return testWith(DRIVERS[nvr.vendor], clientFor(nvr));
    },

    /**
     * Asks the NVR one cheap question; resolves if it answers and accepts the login.
     * @param {object} nvr @returns {Promise<void>}
     */
    checkHealth: (nvr) => withDriver(nvr, (driver, client) => driver.ping(client)),

    /** @param {object} nvr */
    listCameras: (nvr) => withDriver(nvr, (driver, client) => driver.listCameras(client)),

    /** What a camera can do: turn (pan/tilt) and zoom with its own motor. Unknown recorders: nothing. */
    ptzCapabilities: (nvr, cameraNo) => withDriver(nvr, (driver, client) => (
      PTZ_DRIVERS[driver.id] ? PTZ_DRIVERS[driver.id].capabilities(client, cameraNo) : NO_PTZ)),

    /** Starts (or, with all zeros, stops) a continuous move of a camera. */
    ptzMove: (nvr, cameraNo, vector, previous = null) => withDriver(nvr, (driver, client) => {
      if (!PTZ_DRIVERS[driver.id]) throw new IsapiError('NOT_FOUND', 'Moving cameras is not supported for this recorder.');
      return PTZ_DRIVERS[driver.id].move(client, cameraNo, vector, previous);
    }),

    /**
     * Notes which streams carry sound, so live video includes it. Called with every camera list.
     * @param {object} nvr @param {{ main: { id: string, audio?: string }, sub: { id: string, audio?: string } }[]} cameras
     */
    noteAudio(nvr, cameras) {
      cameras.forEach((c) => [c.main, c.sub].forEach((s) => {
        if (s?.id) audioStreams.set(`${nvr.id}:${s.id}`, Boolean(s.audio));
      }));
    },

    /** Renames a camera on the recorder, where the driver supports it. */
    renameCamera: (nvr, cameraNo, name) => withWrite(nvr, ['channelTitle'], (driver, client) => {
      if (!driver.renameCamera) throw new IsapiError('NOT_FOUND', 'Renaming cameras from here is not supported for this recorder yet.');
      return driver.renameCamera(client, cameraNo, name);
    }),

    /** Runs an arbitrary JSON-RPC method on a private-protocol recorder (debug console). */
    rpc: (nvr, method, params, opts = {}) => withDriver(nvr, (driver, client) => {
      if (!driver.rawRpc) throw new IsapiError('NOT_FOUND', 'The RPC console is only available for private-protocol (CP Plus) recorders.');
      return driver.rawRpc(client, method, params, opts);
    }),

    /** Drops a recorder's session so it reconnects / re-registers. @returns {{ dropped: string }} */
    reconnect(nvr) {
      if (routeOf(nvr) === 'cpplus') return { dropped: cpplus.dropSession(nvr) };
      if (routeOf(nvr) === 'isup') { isupClients.delete(nvr.id); return { dropped: 'isup-cache' }; }
      clients.delete(nvr.id);
      detected.delete(nvr.id);
      return { dropped: 'http-cache' };
    },

    /** Reads editable recorder settings (device name, time/NTP), where supported. */
    getSettings: (nvr) => withDriver(nvr, async (driver, client) => {
      if (!driver.getSettings) throw new IsapiError('NOT_FOUND', 'Settings are not available for this recorder yet.');
      // writeAccess: which of them the page may offer to change (some CP Plus writes are off).
      return { ...(await driver.getSettings(client)), writeAccess: settingsWriteAccess(driver.id) };
    }),

    /** Writes changed recorder settings, where supported. */
    setSettings: (nvr, patch) => withWrite(nvr, settingsFeatures(patch), (driver, client) => {
      if (!driver.setSettings) throw new IsapiError('NOT_FOUND', 'Settings are not available for this recorder yet.');
      return driver.setSettings(client, patch);
    }),

    /** Which IP camera feeds each channel, where supported. */
    getCameraConfigs: (nvr) => withDriver(nvr, (driver, client) => {
      if (!driver.getCameraConfigs) throw new IsapiError('NOT_FOUND', 'Camera management is not available for this recorder yet.');
      return driver.getCameraConfigs(client);
    }),

    /** Has the recorder search its LAN for IP cameras, where supported. */
    searchCameras: (nvr) => withDriver(nvr, (driver, client) => {
      if (!driver.searchCameras) throw new IsapiError('NOT_FOUND', 'Camera search is not available for this recorder yet.');
      return driver.searchCameras(client);
    }),

    /** Saves one channel's IP camera settings, where supported. */
    setCameraConfig: (nvr, channel, patch) => withWrite(nvr, ['remoteChannel'], (driver, client) => {
      if (!driver.setCameraConfig) throw new IsapiError('NOT_FOUND', 'Camera management is not available for this recorder yet.');
      return driver.setCameraConfig(client, channel, patch);
    }),

    /** Recorder details for the inspector: device info, recording disks and clock. */
    getOverview: (nvr) => withDriver(nvr, async (driver, client) => ({ ...(await driver.getOverview(client)), vendor: driver.id })),

    /**
     * @param {object} nvr @param {string} streamId
     * @param {{ signal?: AbortSignal }} [opts]  aborts the request if the browser went away
     * @returns {Promise<Buffer>} JPEG bytes
     */
    /**
     * Why a live stream of this recorder was refused lately, in plain words (a CP Plus that
     * already sends its most videos); null when there is nothing to say.
     * @param {object} nvr @param {string} streamId @returns {string|null}
     */
    liveProblem: (nvr, streamId) => (privateVideo(nvr) ? cpplusVideo.liveProblem(nvr.id, streamId) : null),

    /**
     * Whether an unwatched sub stream of this recorder may be kept running in go2rtc for a while
     * (media/warm-keeper.js). Not for CP Plus private-protocol video: its own hub already keeps
     * streams a while, and each held stream would take one of the recorder's places.
     * @param {object} nvr @returns {boolean}
     */
    keepsWarm: (nvr) => !privateVideo(nvr) && !(routeOf(nvr) === 'cpplus' && nvr.registrationId),

    /**
     * How timeline preview pictures (src/previews) are taken for this recorder: "snapshot" (the
     * sub stream's still picture, or the live video while watched), "live" (only from live video
     * someone watches: a CP Plus private-protocol still picture starts a stream and takes one of
     * the recorder's places), or "none" (a CP Plus elsewhere without private video: no pictures).
     * @param {object} nvr @returns {'snapshot'|'live'|'none'}
     */
    previewMode: (nvr) => {
      if (privateVideo(nvr)) return 'live';
      if (routeOf(nvr) !== 'cpplus') return 'snapshot';
      return nvr.registrationId ? 'none' : 'live';
    },

    getSnapshot: (nvr, streamId, opts = {}) => (privateVideo(nvr)
      ? cpplusVideo.snapshot(nvr, streamId, opts)
      : withDriver(nvr, (driver, client) => driver.getSnapshot(client, streamId, opts))),

    /** Whether its video must wait: the recorder was away or has just started, and would count each login against us. */
    isStarting: (nvr) => routeOf(nvr) === 'http' && clientFor(nvr).isStarting?.() === true,

    /**
     * RTSP URL (with credentials, for go2rtc only) and the path shown to users (without);
     * null when this app cannot reach the recorder's video (a CP Plus at another site without
     * private-protocol video: its RTSP port is on a far-away network).
     */
    streamAddress: async (nvr, streamId) => {
      const route = routeOf(nvr);
      const audio = audioStreams.get(`${nvr.id}:${streamId}`) === true;
      if (privateVideo(nvr)) {
        // The camera's own video over the recorder's private protocol, no RTSP: dialled on this
        // network, or dialled back over Auto Connect for a recorder elsewhere. Its sound (when the
        // channel's audio is enabled) comes in the same stream.
        const url = cpplusVideo.liveSource(nvr.id, streamId, { audio });
        return { url, path: `CP Plus private ${streamId}`, audio, audioInSource: true };
      }
      if (route === 'cpplus' && nvr.registrationId) return null;
      if (route === 'isup') {
        // The sound comes inside the video, through the sound relay; without the relay there is none.
        const sound = audio && isup.soundReady === true;
        const url = isup.liveSource(nvr.registrationId, streamId, { audio: sound });
        return { url, path: `ISUP ${nvr.registrationId} ${streamId}`, audio: sound, audioInSource: true };
      }
      const driver = await driverOnly(nvr);
      return { url: buildRtspUrl(nvr, streamId, driver), path: driver.rtspPath(streamId), audio, audioInSource: false };
    },

    /**
     * What this app can do with a recorder's recordings: search them, and play them back.
     * `controls`: the speed and pause of a play session act on the recorder (CP Plus).
     * @param {object} nvr @returns {Promise<{ search: boolean, playback: boolean, controls?: boolean }>}
     */
    recordingSupport: async (nvr) => {
      const route = routeOf(nvr);
      if (route === 'cpplus') {
        const playback = privatePlayback(nvr);
        return { search: true, playback, controls: playback };
      }
      if (route === 'isup') return { search: true, playback: await isup.playbackReady() };
      const driver = await driverOnly(nvr).catch(() => null);
      const hik = driver?.id === hikvisionDriver.id;
      return { search: hik, playback: hik };
    },

    /**
     * What each camera recorded between two clock times (Hikvision only, for now).
     * @param {object} nvr @param {{ cameraNos: number[], from: number, to: number, signal?: AbortSignal }} query
     */
    searchRecordings: (nvr, query) => {
      const unavailable = () => new IsapiError('NOT_FOUND', "Recordings for this recorder aren't available yet.");
      return withDriver(nvr, (driver, client) => {
        // CP Plus: mediaFileFind on its session, the sequence KVMS uses (cpplus/media-find.js).
        if (driver.id === cpplusDriver.id) return searchCpplusRecordings(client, query);
        if (driver.id !== hikvisionDriver.id) throw unavailable();
        return searchRecordings(client, query);
      });
    },

    /**
     * Which days of a month a camera has recordings on, and whether the recorder answered the
     * month at once ("fast": CP Plus 0xa5 frame, Hikvision dailyDistribution) or it was searched
     * day by day ("fallback"). Kept for a while (recordings/calendar.js).
     * @param {object} nvr @param {{ cameraNo: number, year: number, month: number, signal?: AbortSignal }} query
     * @returns {Promise<import('./recordings/calendar.js').CalendarAnswer>}
     */
    recordingCalendar: (nvr, { cameraNo, year, month, signal }) => calendar.month(
      { recorder: `${nvr.id}:${nvr.updatedAt ?? ''}`, cameraNo, year, month, signal },
      () => withDriver(nvr, (driver, client) => {
        if (driver.id === cpplusDriver.id) {
          return { fast: (q) => queryMonthDays(client, q), dayHas: (q) => cpplusDayHasRecording(client, q) };
        }
        if (driver.id !== hikvisionDriver.id) throw new IsapiError('NOT_FOUND', "Recordings for this recorder aren't available yet.");
        return { fast: (q) => hikvisionMonthDays(client, q), dayHas: (q) => hikvisionDayHasRecording(client, q) };
      }),
    ),

    /**
     * go2rtc source that plays a camera's recording from `start` to `end` (clock seconds):
     * through the ISUP gateway, or straight from the recorder over RTSP. Null when unsupported.
     * A CP Plus recording is read over the private protocol: `name` (the play stream) is needed,
     * and `kind: 'download'` asks for the range as fast as the recorder sends it (saving).
     * @param {object} nvr
     * @param {{ cameraNo: number, start: number, end: number, quality?: string, name?: string, kind?: 'play'|'download' }} span
     * @returns {Promise<string|null>}
     */
    playbackSource: async (nvr, { cameraNo, start, end, quality = 'main', name, kind = 'play' }) => {
      const route = routeOf(nvr);
      if (route === 'cpplus') {
        if (!privatePlayback(nvr) || !name) return null;
        const audio = audioStreams.get(`${nvr.id}:${cameraNo}01`) === true;
        return cpplusPlayback.create({ nvr, name, cameraNo, start, end, kind, audio });
      }
      if (route === 'isup') {
        if (!(await isup.playbackReady())) return null;
        return isup.playbackSource(nvr.registrationId, cameraNo, compactClock(start), compactClock(end));
      }
      const driver = await driverOnly(nvr);
      if (driver.id !== hikvisionDriver.id) return null;
      const auth = `${encodeURIComponent(nvr.username)}:${encodeURIComponent(nvr.password)}`;
      const streamType = quality === 'sub' ? 2 : 1;
      return `rtsp://${auth}@${formatHost(nvr.host)}:${nvr.rtspPort}${playbackRtspPath(cameraNo, start, end, streamType)}`;
    },

    /**
     * Where the kept recordings (src/kept) take a camera's recording from, for the recorders that send
     * it faster than it plays: a CP Plus over the private protocol and a Hikvision through the gateway.
     * @param {object} nvr @param {number} cameraNo
     * @returns {Promise<{ key: string, format: 'mpeg'|'dhav', hasSound: boolean, leadSecs: number,
     *   origin: () => import('./kept/parts.js').Origin }|null>}
     */
    keptSource: async (nvr, cameraNo) => {
      const route = routeOf(nvr);
      const common = { key: `${nvr.id}:${nvr.updatedAt ?? ''}:${cameraNo}`, hasSound: audioStreams.get(`${nvr.id}:${cameraNo}01`) === true };
      if (route === 'cpplus' && privatePlayback(nvr)) {
        const download = (part, reader) => cpplusPlayback.feed(nvr, { cameraNo, ...part }, reader);
        return { ...common, format: 'dhav', leadSecs: 0, origin: () => downloadOrigin({ download }) };
      }
      if (route !== 'isup' || !(await isup.playbackReady())) return null;
      const clocks = clockBooks.get(nvr.id) ?? createClockBook();
      clockBooks.set(nvr.id, clocks);
      const urlFor = (from, to) => isup.playbackUrl(nvr.registrationId, cameraNo, from, to);
      return { ...common, format: 'mpeg', leadSecs: KEYFRAME_LEAD_SECS, origin: () => gatewayOrigin({ urlFor, clocks }) };
    },

    /**
     * Whether a camera's sub-stream recording can be played from `start`: a Hikvision reached
     * directly that kept the sub stream then (one search, remembered for 10 minutes per hour of
     * the day). Over ISUP the gateway plays the main stream, so never there.
     * @param {object} nvr @param {number} cameraNo @param {number} start @returns {Promise<boolean>}
     */
    playbackSubAvailable: async (nvr, cameraNo, start) => {
      if (routeOf(nvr) !== 'http') return false;
      const key = `${nvr.id}:${nvr.updatedAt ?? ''}:${cameraNo}:${Math.floor(start / 3600)}`;
      const known = subRecordings.get(key);
      if (known && Date.now() - known.at < SUB_CHECK_KEEP_MS) return known.found;
      const found = await withDriver(nvr, (driver, client) => (driver.id === hikvisionDriver.id
        ? hasSubRecording(client, cameraNo, start, start + SUB_CHECK_SECS) : false)).catch(() => false);
      subRecordings.set(key, { at: Date.now(), found });
      return found;
    },

    /**
     * Speed or pause of a CP Plus play session (on the recorder); null when it has none.
     * @param {object} nvr @param {string} name @param {{ rate?: number, paused?: boolean }} change
     */
    controlPlayback: (nvr, name, change) => (cpplusPlayback ? cpplusPlayback.control(name, nvr.id, change) : null),

    /**
     * Whether a CP Plus play session still runs and where its recording stopped; null when the
     * recorder has no such session (or is not one whose playback the app steers).
     * @param {object} nvr @param {string} name
     */
    playbackStatus: (nvr, name) => (cpplusPlayback ? cpplusPlayback.status(name, nvr.id) : null),

    /**
     * Where a CP Plus save's video starts: the recording time (clock seconds) of the first picture
     * it sent, or null (not known yet, or not a CP Plus save).
     * @param {object} nvr @param {string} name
     */
    savedFrom: (nvr, name) => (cpplusPlayback ? cpplusPlayback.firstSent(name, nvr.id) : null),

    /** A play session's end (the page closed it): a CP Plus recording stops on the recorder. */
    endPlayback: (name) => cpplusPlayback?.close(name) ?? false,

    /**
     * What the recorder logged between two clock times (events/search.js), read only: a CP Plus
     * log over its session, a Hikvision log (and event recordings) over ISAPI or ISUP.
     * @param {object} nvr @param {import('./events/search.js').EventQuery} query
     */
    searchEvents: (nvr, query) => withDriver(nvr, (driver, client) => {
      if (driver.id === cpplusDriver.id) return cpplusEvents(client, query);
      if (driver.id === hikvisionDriver.id) return hikvisionEvents(client, query);
      throw new IsapiError('NOT_FOUND', "Events for this recorder aren't available yet.");
    }),

    /**
     * Recorder health and recorder-wide settings, read only (Hikvision ISAPI GETs; for CP Plus
     * the reads its own web page sends, see drivers/cpplus-health.js).
     * @param {object} nvr @param {{ signal?: AbortSignal }} [opts]
     */
    getRecorderHealth: (nvr, opts = {}) => withDriver(nvr, (driver, client) => {
      if (driver.id === hikvisionDriver.id) return readHikvisionHealth(client, opts);
      if (driver.id === cpplusDriver.id) return readCpplusHealth(client);
      throw new IsapiError('NOT_FOUND', "Health for this recorder isn't available yet.");
    }),

    /**
     * One camera's settings, read only (Hikvision ISAPI GETs, CP Plus configManager reads).
     * @param {object} nvr @param {number} cameraNo @param {{ signal?: AbortSignal }} [opts]
     */
    getCameraSettings: (nvr, cameraNo, opts = {}) => withDriver(nvr, (driver, client) => {
      if (driver.id === cpplusDriver.id) return readCpplusCameraSettings(client, cameraNo);
      if (driver.id !== hikvisionDriver.id) throw new IsapiError('NOT_FOUND', "Camera settings for this recorder aren't available yet.");
      return readHikvisionCameraSettings(client, cameraNo, opts);
    }),

    /** Drops the cached client/session for a removed recorder. */
    forget: (id) => {
      clients.delete(id); detected.delete(id); isupClients.delete(id); cpplus.release(id); cpplusPlayback?.closeRecorder(id); calendar.forget(id); clockBooks.delete(id);
      for (const key of [...audioStreams.keys()]) if (key.startsWith(`${id}:`)) audioStreams.delete(key);
    },

    /** The private-protocol session manager (for the Auto Connect listener and shutdown). */
    sessions: cpplus,

    /**
     * Which settings-change adapter a recorder uses, without contacting it: CP Plus over its
     * private protocol, Hikvision over ISAPI (direct or ISUP); null for the rest. An "auto"
     * recorder on a local address is a Hikvision only once it was detected as one.
     * @param {object} nvr @returns {'cpplus'|'hikvision'|null}
     */
    settingsBrand: (nvr) => {
      const route = routeOf(nvr);
      if (route === 'cpplus') return 'cpplus';
      if (route === 'isup' || nvr.vendor === 'hikvision') return 'hikvision';
      return detected.get(nvr.id)?.driver?.id === hikvisionDriver.id ? 'hikvision' : null;
    },
    /** Whether a recorder is reached through the ISUP gateway (live alerts and talk). */
    isIsup: (nvr) => routeOf(nvr) === 'isup',
    /** The recorder's connection for a settings change: { brand, client } (session or ISAPI client). */
    settingsClient: (nvr) => withDriver(nvr, (driver, client) => ({ brand: driver.id, client })),
  });
}
