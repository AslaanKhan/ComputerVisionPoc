/**
 * Opens a deep link (deep-link.js) once what it needs is loaded: a saved view, one camera
 * enlarged, or a recorder's cameras with its details. A link that arrives before the recorders
 * or views are read waits for them; app.js calls check() after each change.
 */
import { resolveDeepLink } from './deep-link.js';
import { hasUnsavedArrangement, withFocused, withOnly, withView } from './wall-state.js';

/**
 * @param {{ snapshot: () => Parameters<typeof resolveDeepLink>[1],
 *   onView: (id: string) => void, onCamera: (ref: { nvrId: string, cameraNo: number }) => void,
 *   onRecorder: (id: string, refs: object[]) => void, onMissing: (message: string) => void }} actions
 * @returns {{ open: (link: import('./deep-link.js').DeepLink) => void, check: () => void }}
 */
export function createLinkOpener(actions) {
  let pending = null;
  let scheduled = false;

  function apply() {
    scheduled = false;
    if (!pending) return;
    const outcome = resolveDeepLink(pending, actions.snapshot());
    if (outcome.status === 'wait') return;
    pending = null; // before acting: the action changes state, which calls check() again
    if (outcome.status === 'view') actions.onView(outcome.viewId);
    else if (outcome.status === 'camera') actions.onCamera(outcome.ref);
    else if (outcome.status === 'recorder') actions.onRecorder(outcome.nvrId, outcome.refs);
    else actions.onMissing(outcome.message);
  }

  /** Runs outside the current render, so the wall is never changed while it is being drawn. */
  function check() {
    if (!pending || scheduled) return;
    scheduled = true;
    setTimeout(apply, 0);
  }

  return Object.freeze({
    open(link) { pending = link; check(); },
    check,
  });
}

/** Health states in which a recorder may still send its camera list. */
const MAY_ANSWER = new Set(['idle', 'checking', 'online']);

/**
 * The app's link opener: a saved view, one camera (enlarged, the wall behind is kept) or a
 * recorder's cameras with its details. A link that would replace a wall holding unsaved work asks first.
 * @param {{ getState: () => object, setWall: (wall: object) => void,
 *   confirm: (opts: { title: string, text: string, confirmLabel: string }) => Promise<boolean>,
 *   openRecorder: (id: string) => void, showMessage: (kind: string, text: string) => void }} deps
 */
export function createWallLinks({ getState, setWall, confirm, openRecorder, showMessage }) {
  async function replaceWall(what, nextWall) {
    if (hasUnsavedArrangement(getState().wall) && !(await confirm({
      title: `Show ${what}?`, confirmLabel: 'Show it',
      text: 'The wall has an arrangement that is not saved as a view. Showing the link replaces it. Choose Cancel to keep it (View › Save as view… saves it).',
    }))) return;
    setWall(nextWall(getState()));
  }
  const nameOf = (list, id, fallback) => list.find((x) => x.id === id)?.name ?? fallback;
  return createLinkOpener({
    snapshot: () => {
      const s = getState();
      return { ...s, isDown: (id) => !MAY_ANSWER.has(s.health?.[id]?.status ?? 'idle') };
    },
    onView: (id) => replaceWall(nameOf(getState().views.views, id, 'the view'), (s) => withView(s.wall, id, s.views.views)),
    onCamera: (ref) => setWall(withFocused(getState().wall, ref)),
    onRecorder: async (id, refs) => {
      if (refs.length) await replaceWall(`${nameOf(getState().nvrs, id, 'the recorder')}'s cameras`, (s) => withOnly(s.wall, refs));
      openRecorder(id);
    },
    onMissing: (text) => showMessage('error', text),
  });
}
