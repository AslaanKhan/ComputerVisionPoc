/**
 * The Recordings section: search and play what the recorders have stored. The player itself is a
 * separate module (js/recordings/), loaded the first time the section opens; until it exists the
 * section says what is coming.
 */
import { el } from './dom.js';
import { icon } from './icons.js';

/** The recordings module's entry point and its styles. */
export const RECORDINGS_ENTRY = './recordings/index.js';
const RECORDINGS_CSS = 'css/recordings.css';

/** The recorders with recordings this person may play; all of them when there are none, so the page can say why. */
export function playableRecorders(nvrs, can) {
  const playable = nvrs.filter((n) => can('playback.view', { nvrId: n.id }));
  return playable.length ? playable : nvrs;
}

function comingSoon() {
  return el('div', { className: 'page section-empty' }, [
    el('div', { className: 'section-empty-body' }, [
      icon('film-strip', { size: 28 }),
      el('h2', { text: 'Recordings are coming' }),
      el('p', { text: 'Search and play what your recorders have stored, camera by camera and hour by hour, without leaving this app.' }),
      el('p', { className: 'muted', text: 'Until then, use the recorder\'s own app or screen to play back video.' }),
    ]),
  ]);
}

function addStyles() {
  if (document.querySelector(`link[href="${RECORDINGS_CSS}"]`)) return;
  document.head.append(el('link', { attrs: { rel: 'stylesheet', href: RECORDINGS_CSS } }));
}

/**
 * @param {HTMLElement} root
 * @param {{ api: object, getNvrs: () => object[], isReady: () => boolean, onClose: () => void }} deps
 *   isReady: the list of recorders has arrived (the module gets it once, when it is mounted)
 */
export function createRecordingsSection(root, { api, getNvrs, isReady, onClose }) {
  let mounted = null;
  let loading = null;
  let wanted = false; // the section is on screen
  let opened = false; // mounted, or found missing, since the section was last opened
  let pendingLink = null; // a moment to open (recordings-link.js), until the module is mounted

  async function mount() {
    root.replaceChildren(el('p', { className: 'page muted', text: 'Opening recordings…' }));
    let mod;
    try {
      mod = await import(RECORDINGS_ENTRY);
    } catch {
      root.replaceChildren(comingSoon());
      return;
    }
    if (typeof mod.mountRecordings !== 'function') { root.replaceChildren(comingSoon()); return; }
    if (!wanted) return; // left while the module was loading
    addStyles();
    const host = el('div', { className: 'recordings-host' });
    root.replaceChildren(host);
    try {
      mounted = mod.mountRecordings(host, { api, nvrs: getNvrs(), onClose, link: pendingLink });
      pendingLink = null;
    } catch (err) {
      root.replaceChildren(el('div', { className: 'page' }, [
        el('p', { className: 'notice error' }, [icon('warning'), el('span', { className: 'notice-text', text: `Recordings could not open: ${err.message}` })]),
      ]));
    }
  }

  return Object.freeze({
    /** Opens a moment of a recording: now when the page is up, else once it is mounted. */
    openLink(link) {
      if (mounted?.openLink) { mounted.openLink(link); return; }
      pendingLink = link;
    },
    /** Mounts the module when the section opens (once the recorders are known). */
    enter() {
      wanted = true;
      if (opened || loading) return;
      if (!isReady()) { root.replaceChildren(el('p', { className: 'page muted', text: 'Loading your recorders…' })); return; }
      loading = mount().finally(() => { loading = null; opened = wanted; });
    },
    /** Leaving stops playback (the recorder sends nothing nobody watches); coming back opens it afresh. */
    leave() {
      wanted = false;
      opened = false;
      mounted?.destroy?.();
      mounted = null;
    },
  });
}
