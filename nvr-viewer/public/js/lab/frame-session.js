// The "keep every frame of each person (test)" switch, page side: starts a test session on the lab
// server (it gives the session its time limit, 15 minutes unless set), tells the frame worker to save
// each person's crop on every analysed frame, marks the frames the lab picks, and stops when
// switched off, when the time is up, or when the server stops answering. Only where the lab server's
// findings database answers (never on the real app).
import { createSessionCap } from './frame-rank.js';

export const DEFAULT_MINUTES = 15;
const BASE = '/lab-findings/';

async function call(method, path, body) {
  const res = await fetch(`${BASE}${path}`, {
    method, headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => null);
  if (!res.ok || !json?.success) throw new Error(json?.error || `HTTP ${res.status}`);
  return json.data;
}

/**
 * @param {{ link: object, camera: { key: string | null, name: string }, source: string }} options
 *   source: where the lab runs ("panel", "watch", "replay"), saved with the session
 */
export function createFrameSession({ link, camera, source }) {
  let state = 'off'; // off → starting → on → ended
  let session = null; // { id, endsAt }
  let cap = null;
  let worker = { saved: 0, dropped: 0, bytes: 0, waiting: 0, ended: null };
  let note = '';

  async function start(minutes) {
    const length = Number.isInteger(minutes) && minutes >= 1 && minutes <= 60 ? minutes : DEFAULT_MINUTES;
    if (state !== 'off' && state !== 'ended') return;
    state = 'starting';
    note = '';
    try {
      const data = await call('POST', 'frames/sessions', { camera: camera.key, cameraName: camera.name || undefined, source, minutes: length });
      if (state !== 'starting') { call('POST', `frames/sessions/${data.id}/stop`, {}).catch(() => {}); return; } // switched off meanwhile
      session = data;
      cap = createSessionCap({ startedAt: Date.now(), maxMs: data.endsAt - Date.now() });
      worker = { saved: 0, dropped: 0, bytes: 0, waiting: 0, ended: null };
      link.post('session-start', { session: data.id, base: BASE });
      state = 'on';
    } catch (err) {
      state = 'ended';
      note = `The every-frame test could not start: ${err.message}`;
    }
  }

  function stop(why = 'asked') {
    if (state === 'starting') { state = 'off'; return; }
    if (state !== 'on') return;
    state = why === 'asked' ? 'off' : 'ended';
    note = why === 'time' ? 'The every-frame test stopped after its time.' : why === 'asked' ? '' : `The every-frame test stopped (${why}).`;
    cap?.stop(why);
    link.post('session-end', { why });
    const id = session.id;
    setTimeout(() => call('POST', `frames/sessions/${id}/stop`, { dropped: worker.dropped }).catch(() => {}), 3000); // after the last batches
  }

  return Object.freeze({
    start,
    stop,
    /** After a session ended by itself (time, server): back to off, so switching on again starts a new one. */
    reset() { if (state === 'ended') state = 'off'; },
    /** Every frame: stops the session when its time is up. True while crops should be kept. */
    tick() {
      if (state !== 'on') return false;
      if (worker.ended) { stop(worker.ended); return false; }
      if (!cap.open(Date.now())) { stop('time'); return false; }
      return true;
    },
    /** The frame worker's counts (frame-link onSession). */
    workerStatus(status) { if (status.session === session?.id || status.ended) worker = { ...worker, ...status }; },
    /** Marks a frame the lab picked (kind: "face", "face-now", "picture", "picture-old", "look"). */
    pick(trackId, seq, kind) {
      if (state === 'on' && seq !== null) link.post('pick', { mark: { trackId, seq, kind } });
    },
    state: () => state,
    status: () => ({
      state, note, id: session?.id ?? null, ...worker,
      leftMs: session ? Math.max(0, session.endsAt - Date.now()) : 0,
      bytesPerMinute: session ? Math.round(worker.bytes / Math.max(1 / 6, (Math.min(Date.now(), session.endsAt) - session.startedAt) / 60000)) : 0,
    }),
  });
}
