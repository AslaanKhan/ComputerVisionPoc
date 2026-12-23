// "Something isn't working": what the app can find out by itself, each with what to do about it in plain words.
// Nothing here names a recorder, a person or a password, so the report can be sent to support as it is.

const SLOW_MS = 3000;
/** The part for this network needs a moment after the app opens: that is no problem yet. */
const ENGINE_START_MS = 10_000;
const LOOK_MS = 250;
const CLOCK_OFF_MS = 2 * 60_000;
const LOW_DISK_BYTES = 1024 ** 3;
const mb = (bytes) => `${Math.round(bytes / 1024 / 1024).toLocaleString('en')} MB`;

/** @typedef {{ key: string, ok: boolean, title: string, detail: string, fix: string }} Check */
const good = (key, title, detail = '') => Object.freeze({ key, ok: true, title, detail, fix: '' });
const bad = (key, title, detail, fix) => Object.freeze({ key, ok: false, title, detail, fix });

/**
 * @param {{ server: { name: string, call: Function }, info: () => { version: string, serverUrl: string },
 *   engineState: () => { running: boolean, reason: string }, freeDisk: () => Promise<number>,
 *   updates?: { state: () => any }|null, system?: string, now?: () => number, engineStartMs?: number }} deps
 */
export function createTroubleshooter({ server, info, engineState, freeDisk, updates = null, system = '', now = Date.now, engineStartMs = ENGINE_START_MS }) {
  async function serverChecks() {
    const from = now();
    let answer;
    try {
      answer = await server.call('GET', '/api/auth/methods');
    } catch (err) {
      return [bad('server', 'Our server can\'t be reached', err.message, 'Check that this PC is on the internet by opening any website. In an office, ask whether a firewall blocks the address below. Recorders on this network keep working meanwhile.')];
    }
    const took = now() - from;
    if (answer.status >= 500) return [bad('server', 'Our server has a problem', `It answered with error ${answer.status}.`, 'Wait a few minutes and check again. If it stays, tell support.')];
    const checks = [took > SLOW_MS
      ? bad('server', 'The connection to our server is slow', `It took ${(took / 1000).toFixed(1)} seconds to answer.`, 'Video from the server may stop and start. Try a cable instead of Wi-Fi, and close large downloads.')
      : good('server', 'Our server answers', `In ${took} ms.`)];
    const said = Date.parse(String(answer.headers?.date ?? ''));
    if (Number.isFinite(said)) {
      const off = Math.abs(now() - said);
      checks.push(off > CLOCK_OFF_MS
        ? bad('clock', 'This PC\'s clock is wrong', `It is off by about ${Math.round(off / 60_000)} minutes.`, 'In Windows, open Settings, Time & language, Date & time, and choose “Sync now”. A wrong clock makes sign-in codes fail.')
        : good('clock', 'This PC\'s clock is right'));
    }
    return checks;
  }

  async function engineCheck() {
    for (let waited = 0; waited < engineStartMs && !engineState().running; waited += LOOK_MS) await new Promise((r) => { setTimeout(r, LOOK_MS); });
    const { running, reason } = engineState();
    return running ? good('engine', 'Recorders on this network can be reached by the app')
      : bad('engine', 'The part that talks to recorders on this network is not running', reason, 'It starts again by itself. If this is still here after a minute, choose “Restart the app”.');
  }

  async function diskCheck() {
    const free = await freeDisk().catch(() => null);
    if (free === null) return [];
    return [free < LOW_DISK_BYTES ? bad('disk', 'This PC\'s disk is almost full', `${mb(free)} left.`, 'Free some space, or updates and saved videos may fail.') : good('disk', 'There is space on the disk')];
  }

  function updateCheck() {
    const s = updates?.state();
    if (!s) return [];
    if (s.notInstalled) return [bad('update', `Version ${s.notInstalled} did not install`, 'It was downloaded and started, but this is still the earlier version.', 'Close the app on every account of this PC, then choose “Install and restart” again. If your virus scanner stopped it, allow NVR Viewer there. Nothing you saved is lost.')];
    if (s.stage === 'failed') return [bad('update', 'The last update could not be downloaded', s.error, 'It is tried again by itself later, or choose “Check for updates”.')];
    return [good('update', 'Updates work')];
  }

  return Object.freeze({
    /** @returns {Promise<{ checks: Check[], report: string }>} report: the same as text, to send to support */
    async run() {
      const [fromServer, engine, disk] = await Promise.all([serverChecks(), engineCheck(), diskCheck()]);
      const checks = [...fromServer, engine, ...disk, ...updateCheck()];
      const { version, serverUrl } = info();
      const report = [`NVR Viewer ${version}${system ? `, ${system}` : ''}`, `Server: ${serverUrl}`, `Checked: ${new Date(now()).toISOString()}`,
        ...checks.map((c) => `${c.ok ? 'OK ' : 'NOT OK'}  ${c.title}${c.detail ? ` (${c.detail})` : ''}`)].join('\n');
      return Object.freeze({ checks: Object.freeze(checks), report });
    },
  });
}
