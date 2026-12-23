/**
 * What the signed-in person may use here: the capability document of spec §8.5
 * (GET /api/me/capabilities), read at start, again when the org changes or the server's
 * X-Nvr-Policy header changes, and at `constraints.until`.
 *
 * It only hides controls; the server always decides. Markup asks with
 * - `data-perm="a b"`: shown when the person holds any of these permissions (with `data-nvr` and
 *   `data-camera` for one recorder or camera);
 * - `data-cap="x y"`: shown when every one of these features is on for the org.
 * A control that is not allowed gets `data-denied` (CSS hides it), not `hidden`, so a module that
 * shows and hides its own controls never undoes it.
 *
 * With sign-in off (NVR_APP_AUTH=off) there is no document: everything is allowed, nothing is
 * fetched or watched, and the page is exactly as before.
 */
import { watchPolicy } from './auth/auth-fetch.js';
import { request } from './api.js';

const DENIED = 'data-denied';
const SELECTOR = '[data-perm],[data-cap]';
/** setTimeout's longest wait; a later `until` is checked again then. */
const MAX_WAIT_MS = 2_147_483_647;

/** @typedef {{ nvrId?: string, cameraNo?: number }} Ref */

const holds = (list, perm) => Array.isArray(list) && list.includes(perm);

/**
 * The union of org, recorder and camera rights (§8.5), plus `platformPerms` (staff only; the
 * server's addition to §8.5). Without a recorder it means "anywhere":
 * the org, or any recorder or camera; with a recorder but no camera, the recorder or any of its
 * cameras. No document (sign-in off, or nothing read yet) allows everything.
 * @param {object|null} doc @param {string} perm @param {Ref} [ref]
 */
export function allows(doc, perm, { nvrId, cameraNo } = {}) {
  if (!doc) return true;
  if (holds(doc.orgPerms, perm) || holds(doc.platformPerms, perm)) return true;
  const recorders = doc.recorderPerms ?? {};
  const cameras = doc.cameraPerms ?? {};
  if (nvrId == null) {
    return Object.values(recorders).some((l) => holds(l, perm)) || Object.values(cameras).some((l) => holds(l, perm));
  }
  if (holds(recorders[nvrId], perm)) return true;
  if (cameraNo == null) return Object.entries(cameras).some(([key, l]) => key.startsWith(`${nvrId}:`) && holds(l, perm));
  return holds(cameras[`${nvrId}:${cameraNo}`], perm);
}

/**
 * The document of someone signed in but in no organisation: no rights, no features, `noOrg: true`.
 * (Not null: null means sign-in is off, where everything is allowed.)
 */
export const NO_ORG_DOC = Object.freeze({
  noOrg: true, org: null, orgPerms: Object.freeze([]), platformPerms: Object.freeze([]),
  recorderPerms: Object.freeze({}), cameraPerms: Object.freeze({}), features: Object.freeze({}), featureWhyOff: Object.freeze({}),
});

/** @param {object|null} doc @param {string} key */
export const featureIn = (doc, key) => !doc || doc.features?.[key] === true;

const words = (value) => String(value ?? '').split(/\s+/).filter(Boolean);

/** Whether a control marked with data-perm / data-cap may show. @param {object|null} doc @param {Element} node */
export function nodeAllowed(doc, node) {
  if (!doc) return true;
  const perms = words(node.getAttribute('data-perm'));
  const features = words(node.getAttribute('data-cap'));
  const camera = node.getAttribute('data-camera');
  const ref = { nvrId: node.getAttribute('data-nvr') ?? undefined, cameraNo: camera == null ? undefined : Number(camera) };
  return features.every((key) => featureIn(doc, key)) && (!perms.length || perms.some((p) => allows(doc, p, ref)));
}

/**
 * @param {{ load: () => Promise<object>, watch?: typeof watchPolicy, now?: () => number,
 *   setTimer?: typeof setTimeout, clearTimer?: typeof clearTimeout }} deps
 */
export function createCaps({ load, watch = watchPolicy, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout }) {
  let doc = null;
  let policy = null;
  let timer = null;
  let loading = null;
  let unwatch = null;
  let observer = null;
  let watched = null;
  let gone = null;
  const listeners = new Set();

  function scheduleUntil() {
    if (timer) clearTimer(timer);
    timer = null;
    const raw = doc?.constraints?.until;
    const until = typeof raw === 'number' ? raw : Date.parse(raw ?? ''); // ms since the epoch (the server's) or ISO
    if (!Number.isFinite(until)) return;
    timer = setTimer(() => { timer = null; reload(); }, Math.min(MAX_WAIT_MS, Math.max(0, until - now())));
  }

  /** Takes a new document (also the one PUT /api/me/active-org answers with). */
  function set(next, { resetPolicy = false } = {}) {
    if (!next || typeof next !== 'object') return;
    doc = Object.freeze({ ...next });
    if (resetPolicy || policy == null) policy = doc.version ?? null;
    scheduleUntil();
    if (typeof document !== 'undefined') apply(document);
    startObserver();
    listeners.forEach((fn) => fn(doc));
  }

  /** The org they were in is closed to them (removed from it, it was suspended or deleted): told once. */
  function lost() {
    if (!doc?.org || !gone) return;
    const tell = gone;
    gone = null;
    tell();
  }

  function take(next) {
    if (next?.org?.status && next.org.status !== 'active' && !next.support) lost();
    else set(next);
  }

  /** Reads the document again; a failed read keeps the one there is. */
  function reload() {
    loading ??= Promise.resolve().then(load).then(take, (err) => { if (err?.status === 404) lost(); }).finally(() => { loading = null; });
    return loading;
  }

  function onPolicy(version) {
    if (version === policy) return;
    policy = version;
    reload();
  }

  /**
   * Starts with the document /api/me carried, or reads it. A signed-in person in no organisation yet
   * (only things shared with them) has no document: `noOrg` starts with NO_ORG_DOC, which allows nothing,
   * so every org control stays hidden; a later policy change reads the real one if they join an org.
   * @param {object} [first] @param {{ noOrg?: boolean, onGone?: () => void }} [opts]
   *   onGone: the org the page is in is closed to them now
   * @returns {Promise<void>}
   */
  async function start(first, { noOrg = false, onGone = null } = {}) {
    gone = onGone;
    unwatch ??= watch(onPolicy);
    if (first) set(first, { resetPolicy: true });
    else if (noOrg) set(NO_ORG_DOC);
    else await reload();
  }

  /** Marks what may not show under root (root included). @param {ParentNode & Partial<Element>} root */
  function apply(root) {
    const nodes = [...(root.matches?.(SELECTOR) ? [root] : []), ...(root.querySelectorAll?.(SELECTOR) ?? [])];
    nodes.forEach((node) => {
      if (nodeAllowed(doc, node)) node.removeAttribute(DENIED);
      else node.setAttribute(DENIED, '');
    });
  }

  /** Keeps marking controls as the page adds them, once there is a document. @param {Node} root */
  function observe(root) {
    watched = root;
    startObserver();
  }

  function startObserver() {
    if (observer || !doc || !watched || typeof MutationObserver === 'undefined') return;
    observer = new MutationObserver((records) => records.forEach((r) => {
      if (r.type === 'attributes') apply(/** @type {Element} */ (r.target));
      else r.addedNodes.forEach((n) => { if (n.nodeType === 1) apply(/** @type {Element} */ (n)); });
    }));
    observer.observe(watched, { subtree: true, childList: true, attributes: true, attributeFilter: ['data-perm', 'data-cap', 'data-nvr', 'data-camera'] });
  }

  return Object.freeze({
    start, reload, set, apply, observe,
    /** @param {string} perm @param {Ref} [ref] */
    can: (perm, ref) => allows(doc, perm, ref),
    /** @param {string} key */
    feature: (key) => featureIn(doc, key),
    /** Why a feature is off (e.g. NOT_IN_PLAN), or null. @param {string} key */
    whyOff: (key) => (doc && !featureIn(doc, key) ? doc.featureWhyOff?.[key] ?? 'NOT_IN_PLAN' : null),
    /** The document, or null with sign-in off. */
    current: () => doc,
    /** fn(doc) after each change. @returns {() => void} */
    onChange: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
    stop: () => { unwatch?.(); unwatch = null; observer?.disconnect(); observer = null; if (timer) clearTimer(timer); timer = null; },
  });
}

/** The page's capabilities. */
export const caps = createCaps({ load: () => request('GET', 'api/me/capabilities') });
