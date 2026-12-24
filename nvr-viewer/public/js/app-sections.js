/**
 * Wires the app's sections to the shell: Home, Live (the wall, built by app.js), Recordings,
 * AI Lab (internal: only where the server turns it on, see features.js) and Settings. Live's tiles are never torn down: leaving Live
 * only tells the grid it is out of sight, so it stops its video after a few seconds.
 */
import { api } from './api.js';
import { createShell } from './shell.js';
import { startNavMore } from './nav-more.js';
import { createHome } from './home.js';
import { caps } from './caps.js';
import { createRecordingsSection, playableRecorders } from './recordings-section.js';
import { createSettingsPage } from './settings-page.js';
import { overviewsToLoad } from './home-model.js';
import { FEATURE, featureOn } from './features.js';

const $ = (id) => document.getElementById(id);
/** How often Home reads the lab's counts while it is on screen (local lab server only). */
const LAB_FEED_MS = 15_000;

/**
 * @param {{ getState: () => object, grid: { setShown: (shown: boolean, opts?: object) => void },
 *   loadOverview: (id: string) => void, onAdd: () => void, onMenu: (nvr: object, anchor: HTMLElement) => void,
 *   onShowRecorder: (id: string) => void, onRecorderDetails: (id: string) => void,
 *   onCamera: (ref: object) => void, onView: (id: string) => void, onLeaveLive: () => void,
 *   onLink?: (link: import('./deep-link.js').DeepLink) => void }} deps
 *   onLink: a deep link (#/live?view=… or ?nvr=…&cam=…) was opened, e.g. from a phone's QR scan
 *   the on* actions change the wall or open its details; the shell then shows Live.
 *   onLeaveLive: another section is about to show (full screen must end first)
 */
export function createSections(deps) {
  const { getState, grid } = deps;
  let shell = null;
  const go = (section, sub) => shell.go(section, sub);
  const thenLive = (fn) => (...args) => { fn(...args); go('live'); };

  const home = createHome($('section-home'), {
    onLive: () => go('live'),
    onAdd: deps.onAdd,
    onRecordings: () => go('recordings'),
    onShowRecorder: thenLive(deps.onShowRecorder),
    onRecorderDetails: thenLive(deps.onRecorderDetails),
    onCamera: thenLive(deps.onCamera),
    onView: thenLive(deps.onView),
    onLab: (sub = '') => go('lab', sub),
  });
  const settings = createSettingsPage($('section-settings'), { onAdd: deps.onAdd, onMenu: deps.onMenu, onRecordersChanged: deps.onRecordersChanged, onEdit: deps.onEdit });
  /** The AI Lab hub and the lab server's reads: loaded only where the AI lab is on (loadLab). */
  let lab = null;
  let labApi = null;
  const recordings = createRecordingsSection($('section-recordings'), {
    api, getNvrs: () => playableRecorders(getState().nvrs, caps.can), isReady: () => getState().nvrsLoaded, onClose: () => go('home'),
  });

  // Home: today's AI findings, read while Home is on screen and the lab server is there.
  let labTimer = null;
  const labData = { today: null, todayError: '', watch: null, watchError: '' };
  async function refreshLab() {
    if (!labApi) return;
    const [today, watch] = await Promise.allSettled([labApi.loadToday(), labApi.loadWatch()]);
    if (today.status === 'fulfilled') labData.today = today.value;
    labData.todayError = today.status === 'rejected' ? today.reason.message : '';
    if (watch.status === 'fulfilled') labData.watch = watch.value;
    labData.watchError = watch.status === 'rejected' ? watch.reason.message : '';
    home.setLab({ ...labData });
    home.render(getState());
  }
  function syncLabFeed() {
    const want = shell?.current()?.section === 'home' && shell.labPresence() === 'present';
    if (want && !labTimer) { refreshLab(); labTimer = setInterval(refreshLab, LAB_FEED_MS); }
    if (!want && labTimer) { clearInterval(labTimer); labTimer = null; }
  }

  // Home: recorders' disks, asked for rarely (each ask is a request to the recorder).
  const askedAt = {};
  function askOverviews(s) {
    const ids = overviewsToLoad(s, askedAt, Date.now());
    ids.forEach((id) => { askedAt[id] = Date.now(); });
    if (ids.length) setTimeout(() => ids.forEach(deps.loadOverview), 0); // not inside a render
  }

  shell = createShell({
    onLink: deps.onLink,
    // A copied bookmark link: the Recordings section opens that moment once it is mounted.
    onRecordingsLink: (link) => recordings.openLink(link),
    sections: {
      home: { enter: () => { home.render(getState()); askOverviews(getState()); }, leave: () => undefined },
      live: { enter: () => grid.setShown(true), leave: () => { deps.onLeaveLive(); grid.setShown(false); } },
      recordings: { enter: () => recordings.enter(), leave: () => recordings.leave() },
      lab: { enter: (sub) => lab?.enter(sub), leave: () => lab?.leave() },
      settings: { enter: () => settings.render(getState()) },
    },
  });
  shell.onChange(syncLabFeed);
  startNavMore();

  /**
   * Where the server has the AI lab on, loads the hub and asks the lab server whether it is there.
   * Elsewhere none of the lab's code loads and nothing is asked: the AI Lab entry stays hidden.
   */
  async function loadLab() {
    if (!(await featureOn(FEATURE.AI_LAB))) return 'absent';
    try {
      const [{ createLabHub }, presenceApi, { setLabOn }] = await Promise.all([
        import('./lab-hub.js'), import('./lab-presence.js'), import('./lab/lab-toggle.js'),
      ]);
      const { present } = await presenceApi.detectLab();
      if (!present) return 'absent';
      labApi = presenceApi;
      lab = createLabHub($('section-lab'), { onMotionLab: () => { go('live'); setLabOn(true); } });
      return 'present';
    } catch {
      return 'absent';
    }
  }

  return Object.freeze({
    go,
    isLive: () => shell.current()?.section === 'live',
    /** Shows the section in the address (or Home), then looks for the lab in the background (loadLab). */
    start() {
      shell.start();
      grid.setShown(shell.current().section === 'live', { now: true });
      loadLab().then((presence) => {
        lab?.setPresence(presence);
        shell.setLab(presence);
        const now = shell.current();
        if (lab && now?.section === 'lab') lab.enter(now.sub); // the lab page was asked for while it loaded
        syncLabFeed();
      });
    },
    /** Called on every state change: redraws the section on screen (each skips what did not change). */
    render(s) {
      const section = shell.current()?.section;
      if (section === 'home') { home.render(s); askOverviews(s); }
      if (section === 'settings') settings.render(s);
      if (section === 'recordings' && s.nvrsLoaded) recordings.enter(); // waits for the recorders' list
    },
  });
}
