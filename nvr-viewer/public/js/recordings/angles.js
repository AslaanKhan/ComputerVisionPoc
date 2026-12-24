// "Other angles" under a recording: the cameras that see the same place from another side. Each plays the
// same moment, small and without sound, once someone presses its Play; "Open" goes over to it. Shown only
// where the recorder has such cameras (chosen here by the people who manage it), and never in full screen.
import { el } from '../dom.js';
import { icon } from '../icons.js';
import { createRecordingPlayer } from './recording-player.js';

/** This many play at once; more are offered by name. */
export const MAX_PLAYING = 2;
/** Apart from the big picture by more than this, a small one is set right; at a higher speed more is let be. */
const DRIFT_SECS = 1;
const SETTLE_MS = 4_000;
/** Where a small one had nothing, it is asked again only after the big picture moved on this far. */
const NOTHING_SECS = 60;
const HIDDEN_KEY = 'nvr-angles-hidden';

/** The cameras that go with `cameraNo`. @param {readonly [number, number][]} pairs @param {number} cameraNo */
export const anglesOf = (pairs, cameraNo) => pairs.filter((p) => p.includes(cameraNo)).map(([a, b]) => (a === cameraNo ? b : a)).sort((a, b) => a - b);

/** The pairs once `cameraNo` goes with exactly `chosen`. */
export const withAngles = (pairs, cameraNo, chosen) => [...pairs.filter((p) => !p.includes(cameraNo)), ...chosen.map((n) => [Math.min(n, cameraNo), Math.max(n, cameraNo)])];

const storage = () => { try { return globalThis.localStorage ?? null; } catch { return null; } };
const readHidden = () => { try { return storage()?.getItem(HIDDEN_KEY) === '1'; } catch { return false; } };
const keepHidden = (on) => { try { storage()?.setItem(HIDDEN_KEY, on ? '1' : '0'); } catch { /* private window: only for now */ } };

/** Converting for a small picture could take the big one's place on the server: a browser that needs it gets words. */
const noConversion = () => Promise.reject(Object.assign(new Error('not converted for a small picture'), { code: 'NO_CONVERT' }));
/** What is left where this browser cannot play the camera's own video. */
const noPlayer = (_stage, { onState }) => Object.freeze({
  play: () => onState('error', 'This browser cannot show this camera small. Click to open it.'), pause() {}, resume() {}, jump() {}, stop() {},
  setSpeed: () => false, speed: () => 1, position: () => null, isActive: () => false, isPaused: () => false, video: () => null,
});

/**
 * One small picture. Still until it is asked to play; then it follows the big one until it is stopped.
 * @param {{ cameraNo: number, name: string, openVideo: Function, onOpen: () => void, now: () => number, main: () => Main|null,
 *   makePlayer: typeof createRecordingPlayer }} deps  main: where the big picture is, null while it shows nothing
 * @typedef {{ position: number, isPlaying: boolean, rate: number }} Main
 */
function createTile({ cameraNo, name, openVideo, onOpen, now, main, makePlayer }) {
  let isOn = false;
  let failedAt = null;
  let setAt = 0;
  let wanted = null;
  const said = el('span', { className: 'rec-angle-said', attrs: { role: 'status' } });
  const sign = el('span', { className: 'rec-angle-sign' }, [icon('play', { size: 28 })]);
  const stage = el('button', { className: 'rec-angle-stage', attrs: { type: 'button' }, on: { click: () => toggle() } }, [said, sign]);
  const toggleButton = el('button', { className: 'rec-btn', attrs: { type: 'button' }, on: { click: () => toggle() } });
  const element = el('div', { className: 'rec-angle' }, [stage, el('div', { className: 'rec-angle-foot' }, [
    el('span', { className: 'rec-angle-name', text: name }), toggleButton,
    el('button', { className: 'rec-btn', text: 'Open', attrs: { type: 'button', title: `Go over to ${name}` }, on: { click: onOpen } }),
  ])]);
  const player = makePlayer(stage, {
    openVideo, isBuffered: () => true, cameraKey: () => String(cameraNo), onKind: () => undefined, onSound: () => undefined,
    onward: (secs) => secs, onPosition: () => undefined,
    onState: (state, message) => {
      if (state === 'error' || state === 'ended') failedAt = wanted;
      said.textContent = state === 'error' ? message : state === 'ended' ? 'Nothing recorded here then.' : state === 'playing' || state === 'paused' || state === 'idle' ? '' : 'Loading…';
      if (state === 'playing' && !main()?.isPlaying) player.pause(); // beside a paused picture: only the moment itself
    },
  }, { makeDirect: noPlayer });
  player.setMuted(true);

  function draw() {
    const label = `${isOn ? 'Stop' : 'Play'} ${name}`;
    toggleButton.textContent = isOn ? 'Stop' : 'Play';
    [toggleButton, stage].forEach((b) => b.setAttribute('aria-label', label));
    stage.setAttribute('title', label);
    sign.hidden = isOn;
  }

  /** Lets go of the video; it is asked for again when the big picture is followed on. */
  function rest() { player.stop(); failedAt = null; setAt = 0; said.textContent = ''; }

  /** @param {Main} at */
  function follow({ position, isPlaying, rate }) {
    if (!isOn) return;
    wanted = position;
    if (player.speed() !== rate) player.setSpeed(rate);
    if (failedAt !== null && Math.abs(position - failedAt) < NOTHING_SECS) return;
    const isOff = !player.isActive() || Math.abs((player.position() ?? -Infinity) - position) > DRIFT_SECS * Math.max(1, rate);
    if (isOff && now() - setAt > SETTLE_MS && (isPlaying || !player.isActive())) { failedAt = null; setAt = now(); player.play(position); return; }
    if (!player.isActive()) return;
    if (isPlaying && player.isPaused()) player.resume();
    if (!isPlaying && !player.isPaused()) player.pause();
  }

  function toggle() {
    isOn = !isOn;
    draw();
    rest();
    if (!isOn) return;
    if (main()) follow(main()); else said.textContent = 'Plays along once the recording above plays.';
  }
  draw();
  return {
    element, follow, rest,
    /** The big picture went to another moment: no waiting before following it. */
    jumped() { setAt = 0; },
  };
}

/**
 * @param {{ api: { angles: (id: string) => Promise<{ pairs: [number, number][] }>, saveAngles: (id: string, pairs: [number, number][]) => Promise<{ pairs: [number, number][] }>,
 *     video: Function }, formatClock: (secs: number) => string, openCamera: (cameraNo: number) => void,
 *   canEdit: (nvrId: string) => boolean, now?: () => number, makePlayer?: typeof createRecordingPlayer }} deps
 */
export function createAngles({ api, formatClock, openCamera, canEdit, now = Date.now, makePlayer = createRecordingPlayer }) {
  let ctx = { nvrId: '', cameraNo: null, cameras: [], buffered: false };
  let pairs = [];
  let pairsOf = ''; // the recorder `pairs` is of
  let tiles = [];
  let last = null; // the big picture's last known { position, isPlaying, rate }
  let isHidden = readHidden();
  let ticket = 0;

  const nameOf = (n) => ctx.cameras.find((c) => c.cameraNo === n)?.name || `Camera ${n}`;
  const hideButton = el('button', { className: 'rec-btn', attrs: { type: 'button' }, on: { click: () => { isHidden = !isHidden; keepHidden(isHidden); draw(); } } });
  const row = el('div', { className: 'rec-angles-row' });
  const more = el('div', { className: 'rec-angles-more' });
  const editButton = el('button', { className: 'rec-btn', text: 'Choose other angles', attrs: { type: 'button' }, on: { click: () => openEditor() } });
  const form = el('form', { className: 'rec-angles-form', attrs: { hidden: '' } });
  const shown = el('div', { className: 'rec-angles-shown' }, [
    el('div', { className: 'rec-angles-head' }, [el('h3', { text: 'Other angles' }), hideButton]), row, more,
  ]);
  const element = el('section', { className: 'rec-angles', attrs: { 'aria-label': 'Other angles', hidden: '' } }, [shown, form]);

  const stopTiles = () => tiles.forEach((t) => t.rest());
  /** What goes with the camera on screen and is on this recorder. */
  const current = () => anglesOf(pairs, ctx.cameraNo).filter((n) => ctx.cameras.some((c) => c.cameraNo === n));

  function draw() {
    stopTiles();
    const related = current();
    const playing = ctx.buffered ? related.slice(0, MAX_PLAYING) : [];
    tiles = isHidden ? [] : playing.map((cameraNo) => createTile({
      cameraNo, name: nameOf(cameraNo), now, main: () => last, makePlayer, onOpen: () => openCamera(cameraNo),
      openVideo: ((nvrId) => (from, signal, isConverted) => (isConverted ? noConversion() : api.video(nvrId, cameraNo, formatClock(Math.floor(from)), signal)))(ctx.nvrId),
    }));
    row.replaceChildren(...tiles.map((t) => t.element));
    row.hidden = !tiles.length;
    const byName = isHidden ? [] : related.slice(playing.length);
    more.replaceChildren(...byName.map((n) => el('button', { className: 'rec-btn', text: nameOf(n), attrs: { type: 'button', title: `Go over to ${nameOf(n)}` }, on: { click: () => openCamera(n) } })));
    more.hidden = !byName.length;
    hideButton.textContent = isHidden ? 'Show' : 'Hide';
    shown.hidden = !related.length;
    editButton.hidden = !(typeof ctx.cameraNo === 'number' && ctx.cameras.length > 1 && canEdit(ctx.nvrId));
    element.hidden = !related.length && form.hidden;
  }

  function openEditor() {
    const chosen = new Set(current());
    const boxes = ctx.cameras.filter((c) => c.cameraNo !== ctx.cameraNo).map((c) => {
      const input = el('input', { attrs: { type: 'checkbox' } });
      input.checked = chosen.has(c.cameraNo);
      return { cameraNo: c.cameraNo, input, label: el('label', { className: 'rec-angles-box' }, [input, el('span', { text: nameOf(c.cameraNo) })]) };
    });
    const status = el('span', { className: 'rec-export-note', attrs: { role: 'status' } });
    const save = el('button', { className: 'rec-btn rec-btn-main', text: 'Save', attrs: { type: 'submit' } });
    const close = () => { form.hidden = true; draw(); };
    form.replaceChildren(
      el('fieldset', { className: 'rec-angles-set' }, [
        el('legend', { text: `Which cameras also see the place ${nameOf(ctx.cameraNo)} shows?` }), ...boxes.map((b) => b.label),
      ]),
      el('div', { className: 'rec-bm-actions' }, [save, el('button', { className: 'rec-btn', text: 'Cancel', attrs: { type: 'button' }, on: { click: close } }), status]),
    );
    form.onsubmit = async (e) => {
      e.preventDefault();
      save.disabled = true;
      const { nvrId, cameraNo } = ctx;
      const next = withAngles(pairs, cameraNo, boxes.filter((b) => b.input.checked).map((b) => b.cameraNo));
      try {
        const saved = await api.saveAngles(nvrId, next);
        if (ctx.nvrId === nvrId) pairs = saved.pairs;
        if (ctx.nvrId === nvrId && ctx.cameraNo === cameraNo) close(); else draw();
      } catch (err) {
        status.textContent = err.message;
        status.classList.add('rec-status-error');
        save.disabled = false;
      }
    };
    form.hidden = false;
    element.hidden = false;
    element.scrollIntoView?.({ block: 'nearest' });
    boxes[0]?.input.focus?.();
  }

  return Object.freeze({
    element, editButton,
    /** The camera on screen changed ('all' or null: none). @param {typeof ctx} next */
    async setCamera(next) {
      const mine = (ticket += 1);
      ctx = next;
      last = null;
      form.hidden = true;
      if (pairsOf !== ctx.nvrId) pairs = [];
      draw();
      if (pairsOf === ctx.nvrId || !ctx.nvrId) return;
      const found = await api.angles(ctx.nvrId).catch(() => null);
      if (mine !== ticket || !found) return;
      pairs = found.pairs ?? [];
      pairsOf = ctx.nvrId;
      draw();
    },
    /** Where the big picture is, some times a second. @param {{ position: number, isPlaying: boolean, rate: number }} main */
    follow(main) {
      if (last && Math.abs(main.position - last.position) > DRIFT_SECS * Math.max(1, main.rate)) tiles.forEach((t) => t.jumped());
      last = main;
      tiles.forEach((t) => t.follow(main));
    },
    /** The small ones rest (full screen, another view, nothing playing). */
    rest() { last = null; stopTiles(); },
    /** Another recorder's list is read afresh. */
    forget() { pairsOf = ''; },
  });
}
