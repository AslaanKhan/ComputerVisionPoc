import { timeOfDay } from './format.js';

/** How often the selected recorder is asked whether it still answers. */
export const HEALTH_INTERVAL_MS = 15_000;
const EVERY = `Checking again every ${HEALTH_INTERVAL_MS / 1000} seconds.`;

/**
 * @typedef {{ status: 'idle'|'checking'|'online'|'offline'|'auth'|'error',
 *   latencyMs?: number, code?: string, message?: string, checkedAt?: number }} Health
 */

const VIEWS = Object.freeze({
  idle: { tone: 'unknown', label: 'Not checked', title: () => 'Not checked yet.' },
  checking: { tone: 'checking', label: 'Checking', title: () => 'Asking the recorder whether it answers.' },
  online: { tone: 'online', label: 'Online', title: (h) => `It answered in ${h.latencyMs ?? '?'} ms.` },
  offline: { tone: 'offline', label: 'Not responding', title: (h) => h.message || 'The recorder did not answer.' },
  auth: { tone: 'warn', label: 'Wrong password', title: () => 'The recorder rejected the user name or password.' },
  error: { tone: 'warn', label: 'Needs attention', title: (h) => h.message || 'The recorder answered with an error.' },
});

/**
 * Short label, dot tone and hover text for a recorder's reachability.
 * @param {Health} health
 * @returns {{ tone: string, label: string, title: string }}
 */
export function healthView(health) {
  const view = VIEWS[health?.status] ?? VIEWS.idle;
  return { tone: view.tone, label: view.label, title: view.title(health ?? {}) };
}

/**
 * Banner text for a recorder that is not fine, or null when nothing needs saying.
 * @param {Health} health
 * @param {{ name: string, lastSeenAt: number|null }} context
 * @returns {{ kind: 'error'|'info', text: string }|null}
 */
export function healthNotice(health, { name, lastSeenAt }) {
  switch (health?.status) {
    case 'offline': {
      const history = lastSeenAt
        ? `Last answered at ${timeOfDay(lastSeenAt)}. The cameras below are from then.`
        : 'Check that this computer is on the same network as the recorder and that the recorder is powered on.';
      return { kind: 'error', text: `${name} is not responding. ${history} ${EVERY}` };
    }
    case 'auth':
      return {
        kind: 'error',
        text: `${name} rejected the user name or password. Automatic checks are paused so the recorder does not lock the account. Fix the password with “Edit recorder…” in the recorder's ⋯ menu.`,
      };
    case 'error':
      return { kind: 'error', text: `${name} answered, but with a problem: ${health.message || 'unknown error.'} ${EVERY}` };
    default:
      return null;
  }
}

/**
 * Asks one recorder at a time whether it answers, now and then every interval.
 * A late answer about a recorder the user already left is dropped. After a rejected
 * login it stops, so repeated attempts never lock the NVR account.
 * @param {{ check: (id: string) => Promise<Health>, onResult: (id: string, health: Health) => void,
 *   schedule?: (fn: () => void, ms: number) => unknown, cancel?: (timer: unknown) => void, intervalMs?: number }} options
 */
export function createHealthPoller({
  check, onResult,
  schedule = (fn, ms) => setTimeout(fn, ms),
  cancel = (timer) => clearTimeout(timer),
  intervalMs = HEALTH_INTERVAL_MS,
}) {
  let target = null;
  let timer = null;
  let run = 0;

  const clearTimer = () => {
    if (timer !== null) cancel(timer);
    timer = null;
  };

  async function tick() {
    clearTimer();
    const id = target;
    if (!id) return;
    const token = ++run;
    let health;
    try {
      health = await check(id);
    } catch (err) {
      health = { status: 'error', code: err?.code ?? 'ERROR', message: err?.message ?? 'The check failed.' };
    }
    if (token !== run || id !== target) return;
    onResult(id, health);
    if (health.status !== 'auth') timer = schedule(tick, intervalMs);
  }

  return Object.freeze({
    /** Starts checking a recorder, replacing any previous one. @param {string} id */
    start: (id) => { target = id; tick(); },
    /** Checks the current recorder at once (e.g. after a network change). */
    checkNow: () => { tick(); },
    /** Stops all checking. */
    stop: () => { target = null; run += 1; clearTimer(); },
  });
}

/** How often recorders that are not on the wall are checked. */
export const BACKGROUND_INTERVAL_MS = 30_000;

/**
 * Checks every recorder, strictly one request at a time: recorders on the wall every
 * `intervalFor(id)` (15 s by default), the rest more gently. A recorder that rejects the
 * login is paused until `checkNow(id)`, so its account never gets locked by retries.
 * @param {{ check: (id: string) => Promise<Health>, onResult: (id: string, health: Health) => void,
 *   intervalFor?: (id: string) => number, schedule?: (fn: () => void, ms: number) => unknown,
 *   cancel?: (timer: unknown) => void, now?: () => number }} options
 */
export function createFleetPoller({
  check, onResult,
  intervalFor = () => HEALTH_INTERVAL_MS,
  schedule = (fn, ms) => setTimeout(fn, ms),
  cancel = (timer) => clearTimeout(timer),
  now = () => Date.now(),
}) {
  let ids = [];
  let due = new Map();
  let paused = new Set();
  let busy = false;
  let stopped = false;
  let timer = null;

  const clearTimer = () => {
    if (timer !== null) cancel(timer);
    timer = null;
  };

  const nextId = () => ids
    .filter((id) => !paused.has(id))
    .reduce((best, id) => (best === null || due.get(id) < due.get(best) ? id : best), null);

  async function run(id) {
    busy = true;
    let health;
    try {
      health = await check(id);
    } catch (err) {
      health = { status: 'error', code: err?.code ?? 'ERROR', message: err?.message ?? 'The check failed.' };
    }
    busy = false;
    if (stopped || !ids.includes(id)) { pump(); return; }
    if (health.status === 'auth') paused = new Set([...paused, id]);
    else due = new Map(due).set(id, now() + intervalFor(id));
    onResult(id, health);
    pump();
  }

  function pump() {
    if (busy || stopped) return;
    clearTimer();
    const id = nextId();
    if (id === null) return;
    const wait = due.get(id) - now();
    if (wait > 0) timer = schedule(pump, wait);
    else run(id);
  }

  return Object.freeze({
    /** Sets which recorders to check; new ones are checked soon, removed ones dropped. @param {string[]} next */
    setTargets(next) {
      stopped = false;
      ids = [...next];
      due = new Map(ids.map((id) => [id, due.get(id) ?? 0]));
      paused = new Set([...paused].filter((id) => ids.includes(id)));
      pump();
    },
    /** Checks one recorder (or all when no id) as soon as possible, resuming a paused one. @param {string} [id] */
    checkNow(id) {
      const targets = id ? [id] : ids;
      paused = new Set([...paused].filter((p) => !targets.includes(p)));
      due = new Map(due);
      targets.forEach((t) => { if (ids.includes(t)) due.set(t, 0); });
      pump();
    },
    /** Re-plans the waiting check after intervals changed (e.g. the wall shows other recorders). */
    reschedule() {
      due = new Map(ids.map((id) => [id, Math.min(due.get(id) ?? 0, now() + intervalFor(id))]));
      pump();
    },
    /** @param {string} id @returns {boolean} whether checks for this recorder are paused */
    isPaused: (id) => paused.has(id),
    /** Stops all checking. */
    stop() { stopped = true; clearTimer(); },
  });
}

/**
 * One combined status for a recorder row: reachability plus how many cameras are up.
 * @param {Health} health @param {{ total: number, offline: number }|null} counts  null while unknown
 * @returns {{ tone: 'online'|'warn'|'offline'|'checking'|'unknown', label: string, title: string }}
 */
export function recorderStatus(health, counts) {
  const base = healthView(health);
  const status = health?.status ?? 'idle';
  if (status === 'offline') return { tone: 'offline', label: 'Not responding', title: base.title };
  if (status === 'auth') return { tone: 'offline', label: 'Wrong password', title: base.title };
  if (status === 'error') return { tone: 'warn', label: 'Needs attention', title: base.title };
  const isSingle = counts?.total === 1; // a standalone camera, or a one-channel recorder
  if (status !== 'online') {
    return { tone: 'checking', label: counts?.total > 1 ? `Checking · ${counts.total} cameras` : 'Checking…', title: base.title };
  }
  if (!counts || !counts.total) return { tone: 'online', label: 'Online', title: base.title };
  const down = counts.offline ?? 0; // cameras whose state is unknown count as up
  if (isSingle) {
    return down
      ? { tone: 'warn', label: 'Online · no video', title: `${base.title} It is not sending video.` }
      : { tone: 'online', label: 'Online', title: `${base.title} It is sending video.` };
  }
  const plural = down === 1 ? 'camera is' : 'cameras are';
  return {
    tone: down ? 'warn' : 'online',
    label: `Online · ${counts.total - down}/${counts.total} cameras`,
    title: down ? `${base.title} ${down} ${plural} not sending video.` : `${base.title} Every camera is sending video.`,
  };
}
