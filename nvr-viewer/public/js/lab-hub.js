/**
 * The AI Lab section (local lab server only): one place for the lab's tools. The overview says
 * what the lab saw today and what it is watching; each tool page from tools/lab is shown inside
 * the section. The Motion lab runs on the live wall, so it opens Live.
 */
import { el } from './dom.js';
import { icon } from './icons.js';
import { loadToday, loadWatch } from './lab-presence.js';
import { renderLabToday } from './home-lab.js';

/** The lab's pages, served by the lab server under the app's path. */
const TOOLS_BASE = 'lab-tools/';
/** How often the overview reads the lab's counts and watching status while it is on screen. */
const OVERVIEW_REFRESH_MS = 15_000;

export const LAB_PAGES = Object.freeze([
  { id: 'findings', label: 'Findings and people', icon: 'user-focus', page: 'findings.html',
    text: 'The faces and moving people the lab noticed, grouped. Give them names and see when each was seen.' },
  { id: 'watch', label: 'Watch cameras', icon: 'eye', page: 'findings.html#watch-title',
    text: 'Record cameras and run the lab on them unattended while this computer is on.' },
  { id: 'replay', label: 'Replay', icon: 'clock-counter-clockwise', page: 'replay.html',
    text: 'Play back what a camera recorded, with what the lab noticed at the time.' },
  { id: 'map', label: 'Camera map', icon: 'map-trifold', page: 'map.html',
    text: 'Place the cameras like a puzzle and say where each side of a picture leads.' },
  { id: 'mark', label: 'Mark test frames', icon: 'crosshair', page: 'mark.html',
    text: 'Box what is really in saved frames, so the lab can be scored against it.' },
  { id: 'score', label: 'Score the lab', icon: 'list-checks', page: 'score.html',
    text: 'Run the room scan on every marked frame and count what it found, missed and invented.' },
]);

const pageOf = (id) => LAB_PAGES.find((p) => p.id === id) ?? null;

/**
 * @param {HTMLElement} root
 * @param {{ onMotionLab: () => void }} handlers
 */
export function createLabHub(root, { onMotionLab }) {
  let sub = null;
  let timer = null;
  let presence = 'checking';
  let frameSrc = '';
  const data = { today: null, todayError: '', watch: null, watchError: '' };

  const navLink = (id, label, iconName) => el('a', {
    className: 'lab-subnav-link', attrs: { href: `#/lab${id ? `/${id}` : ''}`, 'data-sub': id },
  }, [icon(iconName, { size: 16 }), el('span', { text: label })]);

  const subnav = el('nav', { className: 'lab-subnav', attrs: { 'aria-label': 'AI lab pages' } }, [
    el('ul', {}, [
      el('li', {}, [navLink('', 'Overview', 'flask')]),
      ...LAB_PAGES.slice(0, 4).map((p) => el('li', {}, [navLink(p.id, p.label, p.icon)])),
    ]),
    el('p', { className: 'lab-subnav-head', text: 'Test set' }),
    el('ul', {}, LAB_PAGES.slice(4).map((p) => el('li', {}, [navLink(p.id, p.label, p.icon)]))),
    el('div', { className: 'lab-subnav-foot' }, [
      el('button', { className: 'btn btn-sm lab-motion-btn', attrs: { type: 'button' }, on: { click: onMotionLab } }, [
        icon('pulse', { size: 14 }), 'Motion lab on a camera',
      ]),
      el('p', { className: 'muted', text: 'Opens Live and shows, on the selected camera, how movement is spotted and followed.' }),
    ]),
  ]);
  const pane = el('div', { className: 'lab-pane' });
  const frame = el('iframe', { className: 'lab-frame', attrs: { title: 'AI lab page' }, on: { load: () => tidyFrame() } });
  const frameHead = el('div', { className: 'lab-frame-head' });
  const framePane = el('div', { className: 'lab-frame-pane' }, [frameHead, frame]);
  const overview = el('div', { className: 'page lab-overview' });
  root.replaceChildren(el('div', { className: 'lab-hub' }, [subnav, pane]));

  /** The lab pages carry their own links between each other; inside the hub the side list does that. */
  function tidyFrame() {
    try {
      const doc = frame.contentDocument;
      if (!doc || doc.getElementById('hub-embedded')) return;
      const style = doc.createElement('style');
      style.id = 'hub-embedded';
      style.textContent = '.lab-nav { display: none !important; }';
      doc.head.append(style);
    } catch { /* another origin: leave the page as it is */ }
  }

  /**
   * Leaving the section closes the lab page: some keep working while open (playing video, reading
   * every camera's picture), and nobody sees them. Coming back opens it again.
   */
  function closeFrame() {
    if (framePane.isConnected) pane.replaceChildren();
    frame.removeAttribute('src');
    frameSrc = '';
  }

  function renderOverview() {
    const slot = el('div', { className: 'lab-today' });
    renderLabToday(slot, data, () => undefined);
    slot.querySelector('.home-block-head button')?.remove(); // "Open AI Lab": already here
    overview.replaceChildren(
      el('p', { className: 'lab-intro', text: 'Try-outs of detection on your own cameras. Everything runs and stays on this computer.' }),
      slot,
      el('section', { className: 'home-block', attrs: { 'aria-labelledby': 'lab-tools-title' } }, [
        el('div', { className: 'home-block-head' }, [el('h2', { text: 'Tools', attrs: { id: 'lab-tools-title' } })]),
        el('ul', { className: 'lab-tool-list' }, [
          el('li', {}, [
            el('button', { className: 'lab-tool', attrs: { type: 'button' }, on: { click: onMotionLab } }, [
              icon('pulse', { size: 20 }),
              el('span', { className: 'lab-tool-text' }, [
                el('strong', { text: 'Motion lab on a camera' }),
                el('span', { text: 'Opens Live and shows, on the selected camera, how movement is spotted, identified and followed.' }),
              ]),
              icon('caret-right', { size: 12 }),
            ]),
          ]),
          ...LAB_PAGES.map((p) => el('li', {}, [
            el('a', { className: 'lab-tool', attrs: { href: `#/lab/${p.id}` } }, [
              icon(p.icon, { size: 20 }),
              el('span', { className: 'lab-tool-text' }, [el('strong', { text: p.label }), el('span', { text: p.text })]),
              icon('caret-right', { size: 12 }),
            ]),
          ])),
        ]),
      ]),
    );
  }

  async function refreshOverview() {
    const [today, watch] = await Promise.allSettled([loadToday(), loadWatch()]);
    data.today = today.status === 'fulfilled' ? today.value : data.today;
    data.todayError = today.status === 'rejected' ? today.reason.message : '';
    data.watch = watch.status === 'fulfilled' ? watch.value : data.watch;
    data.watchError = watch.status === 'rejected' ? watch.reason.message : '';
    if (sub === '') renderOverview();
  }

  function showPage(page) {
    frameHead.replaceChildren(
      el('a', { className: 'btn btn-quiet btn-sm', attrs: { href: `${TOOLS_BASE}${page.page}`, target: '_blank', rel: 'noopener' } }, [
        icon('arrow-square-out', { size: 14 }), `Open ${page.label.toLowerCase()} in a new tab`,
      ]),
    );
    const src = `${TOOLS_BASE}${page.page}`;
    frame.title = page.label;
    if (frame.isConnected && frameSrc && frameSrc !== src) {
      // Already showing a lab page: replace it, so Back leaves the page instead of stepping inside the frame.
      frameSrc = src;
      try { frame.contentWindow.location.replace(new URL(src, document.baseURI).href); return; } catch { /* below */ }
    }
    frameSrc = src;
    if (frame.getAttribute('src') !== src) frame.setAttribute('src', src);
    if (!framePane.isConnected) pane.replaceChildren(framePane);
  }

  function show() {
    subnav.querySelectorAll('[data-sub]').forEach((a) => {
      if (a.dataset.sub === sub) a.setAttribute('aria-current', 'page');
      else a.removeAttribute('aria-current');
    });
    clearInterval(timer);
    timer = null;
    if (presence !== 'present') {
      pane.replaceChildren(el('p', { className: 'page muted', text: 'Looking for the lab on this computer…' }));
      return;
    }
    const page = pageOf(sub);
    if (page) { showPage(page); return; }
    renderOverview();
    pane.replaceChildren(overview);
    refreshOverview();
    timer = setInterval(refreshOverview, OVERVIEW_REFRESH_MS);
  }

  return Object.freeze({
    enter(next) { sub = next; show(); },
    leave() {
      sub = null;
      clearInterval(timer);
      timer = null;
      closeFrame();
    },
    setPresence(next) { presence = next; if (sub !== null) show(); },
  });
}
