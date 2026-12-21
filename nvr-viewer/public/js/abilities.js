import { el } from './dom.js';
import { icon } from './icons.js';

/**
 * What a camera can do, in words people use: sound, turning (pan/tilt) and zooming with its own
 * motor, and zooming into the picture (every camera, done in the browser).
 * @typedef {{ sound: string, move: boolean|null, zoom: boolean|null, checked: boolean }} Abilities
 *   sound: the sound codec ('' = no sound). checked: the recorder was asked about moving;
 *   move/zoom: null while it is being asked, or when it could not answer (busy).
 */

/**
 * @param {{ main?: { audio?: string }, sub?: { audio?: string } }|null} camera
 * @param {{ move: boolean, zoom: boolean }|null|undefined} ptz  undefined: not asked yet; null: no answer
 * @returns {Abilities}
 */
export function cameraAbilities(camera, ptz) {
  return Object.freeze({
    sound: camera?.main?.audio || camera?.sub?.audio || '',
    move: ptz ? ptz.move : null,
    zoom: ptz ? ptz.zoom : null,
    checked: ptz !== undefined,
  });
}

/** Whether the camera itself can be steered (turned or zoomed). */
export const canSteer = (a) => Boolean(a.move || a.zoom);

/** Short labels, one per ability the camera has (nothing for what it lacks). @param {Abilities} a */
export function abilityLabels(a) {
  return [
    a.sound ? { icon: 'speaker-high', text: 'Sound' } : null,
    a.move ? { icon: 'arrows-out-cardinal', text: 'Moves' } : null,
    a.zoom ? { icon: 'magnifying-glass-plus', text: 'Zooms' } : null,
  ].filter(Boolean);
}

/** One line for a tooltip: what the camera has and lacks. @param {Abilities} a */
export function abilitySummary(a) {
  const unknown = a.checked ? 'not known whether it can move (the recorder was busy)' : 'checking whether it can move';
  const steer = a.move === null ? unknown : (canSteer(a)
    ? `it can ${[a.move ? 'turn' : '', a.zoom ? 'zoom' : ''].filter(Boolean).join(' and ')} by itself`
    : 'it cannot move or zoom by itself');
  return `${a.sound ? 'Has sound' : 'No sound'}; ${steer}. Every camera can be zoomed in the picture.`;
}

/** Small icons for a camera row or tile. @param {Abilities} a @returns {HTMLElement} */
export function abilityIcons(a, { size = 12 } = {}) {
  const labels = abilityLabels(a);
  return el('span', {
    className: 'abilities', attrs: { title: abilitySummary(a), 'aria-label': abilitySummary(a), role: 'img' },
  }, labels.map((l) => icon(l.icon, { size })));
}

/**
 * Rows for the camera details panel.
 * @param {Abilities} a @returns {Array<[string, string]>}
 */
export function abilityFacts(a) {
  const unknown = a.checked ? 'Not known yet (the recorder was busy)' : 'Checking…';
  const yesNo = (v, yes, no) => (v === null ? unknown : (v ? yes : no));
  return [
    ['Sound', a.sound ? `Yes (${a.sound})` : 'No'],
    ['Turns by itself', yesNo(a.move, 'Yes: use Move on its tile', 'No (fixed camera)')],
    ['Zooms by itself', yesNo(a.zoom, 'Yes: use Move on its tile', 'No')],
    ['Zoom in the picture', 'Yes: scroll on the picture, or use + and − on its tile'],
  ];
}
