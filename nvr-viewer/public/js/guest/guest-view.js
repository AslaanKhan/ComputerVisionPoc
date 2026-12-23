/**
 * The guest view (#/guest, spec §9.8, §13, T6.7): what a share link opens, with nothing else of the app.
 * Live video of the link's cameras (one camera, or a view's), or a saved clip to download; the time
 * the link stops working. When the link ends (its time is up, or it is withdrawn), the video stops and
 * the page says so. It never sends the guest to the sign-in page.
 */
import { el } from '../dom.js';
import { icon } from '../icons.js';
import { createRequest } from '../api.js';
import { livePlayerUrl } from '../live-webrtc.js';
import { watchLivePlayer } from '../live-player.js';
import { ENDED_TEXT, SIGNED_IN_TEXT, guestCameras, guestEnd, untilText } from './guest-model.js';

const CHECK_MS = 30_000;
/** setTimeout's longest wait (about 24.8 days); a longer one fires at once. */
const MAX_TIMER_MS = 2 ** 31 - 1;
const APP_NAME = 'NVR Viewer';

function frame(doc) {
  const title = el('h1', { className: 'guest-title', attrs: { id: 'guest-title', tabindex: '-1' } });
  const until = el('p', { className: 'guest-until', attrs: { role: 'status', 'aria-live': 'polite' } });
  const content = el('div', { className: 'guest-content' });
  const view = el('main', { className: 'guest-view', attrs: { id: 'guest-view', 'aria-labelledby': 'guest-title' } }, [
    el('header', { className: 'guest-head' }, [
      el('span', { className: 'auth-brand' }, [
        el('span', { className: 'auth-brand-mark', attrs: { 'aria-hidden': 'true' } }, [icon('video-camera', { size: 18 })]),
        el('span', { text: APP_NAME }),
      ]),
      title, until,
    ]),
    content,
  ]);
  doc.getElementById('guest-view')?.remove();
  doc.body.dataset.auth = 'guest';
  doc.body.append(view);
  return { title, until, content };
}

/** One camera's live tile: the go2rtc player in a frame, with its problem in words when it has one. */
function liveTile(camera, media) {
  const name = camera.name || `Camera ${camera.cameraNo}`;
  const problem = el('p', { className: 'guest-problem', attrs: { role: 'status' } });
  const stream = camera.sub ?? camera.main;
  const player = stream?.stream ? el('iframe', {
    className: 'guest-video', attrs: { title: `Live: ${name}`, src: livePlayerUrl(media, stream, false), allow: 'autoplay; fullscreen' },
  }) : null;
  if (player) {
    player.addEventListener('load', () => watchLivePlayer(player, {
      onError: (text) => { problem.textContent = text; }, onPlaying: () => { problem.textContent = ''; },
    }));
  } else {
    problem.textContent = 'This camera sends no video right now.';
  }
  return el('figure', { className: 'guest-tile' }, [
    el('div', { className: 'guest-frame' }, [player]),
    el('figcaption', {}, [el('strong', { text: name })]),
    problem,
  ]);
}

/** The link's cameras, read per recorder; a recorder that does not answer says so. */
async function liveTiles(request, cameras) {
  const byNvr = new Map();
  for (const c of cameras) byNvr.set(c.nvrId, [...(byNvr.get(c.nvrId) ?? []), c.cameraNo]);
  const groups = await Promise.all([...byNvr].map(async ([nvrId, numbers]) => {
    try {
      const answer = await request('GET', `api/nvrs/${encodeURIComponent(nvrId)}/cameras`, undefined, { handle: false });
      const list = (answer?.cameras ?? []).filter((c) => numbers.includes(c.cameraNo));
      return list.map((c) => liveTile(c, answer?.media));
    } catch {
      return [el('p', { className: 'guest-problem', text: 'The recorder with these cameras is not answering. Try again in a minute.' })];
    }
  }));
  return groups.flat();
}

/** The words of a download link by its kind (GET /api/guest/link `kind`): a saved video or an evidence pack. */
const DOWNLOAD_WORDS = Object.freeze({
  clip: { title: 'Shared video', named: 'Saved video', unnamed: 'A saved video was shared with you.', button: 'Download the video' },
  evidence: { title: 'Shared evidence pack', named: 'Evidence pack', unnamed: 'An evidence pack was shared with you.', button: 'Download the evidence pack' },
});
const downloadWords = (kind) => DOWNLOAD_WORDS[kind] ?? DOWNLOAD_WORDS.clip;

function clipBlock(clip, kind) {
  const words = downloadWords(kind);
  return el('div', { className: 'guest-clip' }, [
    el('p', { text: clip.name ? `${words.named}: ${clip.name}` : words.unnamed }),
    el('a', { className: 'btn btn-primary', attrs: { href: clip.url, download: '' } }, [icon('download-simple', { size: 16 }), el('span', { text: words.button })]),
  ]);
}

/**
 * @param {{ request?: Function, doc?: Document, now?: () => number,
 *   timers?: { setTimeout: Function, setInterval: Function, clearTimeout: Function, clearInterval: Function } }} [deps]
 * @returns {Promise<{ stop: () => void, shown: boolean }>} shown false: sign-in is off here, the app starts as before
 */
export async function startGuest({ request = createRequest(), doc = document, now = Date.now, timers = globalThis } = {}) {
  let caps = null;
  try {
    caps = await request('GET', 'api/me/capabilities', undefined, { handle: false });
  } catch (err) {
    if (err?.status === 404) return { stop: () => undefined, shown: false }; // a server without sign-in
    caps = null;
  }
  const handles = [];
  if (caps?.mode === 'legacy') return { stop: () => undefined, shown: false };
  const view = frame(doc);
  const stop = () => { handles.forEach(([kind, h]) => (kind === 'i' ? timers.clearInterval(h) : timers.clearTimeout(h))); };
  const say = (title, text) => {
    stop();
    view.title.textContent = title;
    view.until.textContent = '';
    view.content.replaceChildren(el('p', { className: 'guest-note', text }));
    doc.title = `${title} · ${APP_NAME}`;
  };
  const ended = () => say('Link ended', ENDED_TEXT);

  if (!caps) {
    ended();
    return { stop, shown: true };
  }
  if (caps.mode !== 'guest') {
    say('Shared video', SIGNED_IN_TEXT);
    view.content.append(el('a', { className: 'btn btn-primary', text: 'Open the app', attrs: { href: '#/home' },
      on: { click: (e) => { e.preventDefault(); history.replaceState(history.state, '', '#/home'); location.reload(); } } }));
    return { stop, shown: true };
  }
  // The link's own description: its label, end and (a clip or evidence link) the download. Optional: cameras still show without it.
  const link = await request('GET', 'api/guest/link', undefined, { handle: false }).catch(() => null);
  const cameras = guestCameras(caps);
  const title = link?.label || (link?.clip ? downloadWords(link.kind).title : cameras.length === 1 ? 'Shared camera' : 'Shared cameras');
  view.title.textContent = title;
  doc.title = `${title} · ${APP_NAME}`;
  const end = guestEnd(caps, link);
  view.until.textContent = untilText(end, now());

  const parts = [link?.clip?.url ? clipBlock(link.clip, link.kind) : null, ...(cameras.length ? await liveTiles(request, cameras) : [])].filter(Boolean);
  view.content.replaceChildren(...(parts.length ? [el('div', { className: 'guest-grid', attrs: { 'data-count': String(Math.min(cameras.length, 4)) } }, parts)]
    : [el('p', { className: 'guest-note', text: 'There is nothing to show on this link right now.' })]));
  view.title.focus?.({ preventScroll: true });

  // Longer than a timer can hold (it would fire at once): the check below ends the page instead.
  const wait = end ? Math.max(0, end - now()) : Infinity;
  if (wait <= MAX_TIMER_MS) handles.push(['t', timers.setTimeout(ended, wait)]);
  // A withdrawn link ends its guests within 30 s (spec §9.8): ask again on the same rhythm.
  handles.push(['i', timers.setInterval(async () => {
    try {
      const again = await request('GET', 'api/me/capabilities', undefined, { handle: false });
      if (again?.mode !== 'guest' || guestCameras(again).length < cameras.length) ended();
    } catch {
      ended();
    }
  }, CHECK_MS)]);
  return { stop, shown: true };
}
