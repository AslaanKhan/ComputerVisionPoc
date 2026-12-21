import { el } from './dom.js';
import { PRESET_IDS, choiceLabel, isCustom, resolveShape, sameChoice } from './shapes.js';

/**
 * The Layout menu: a small picture of every layout, the drawn ones, and "Customise layout…".
 * @typedef {import('./shapes.js').LayoutChoice} LayoutChoice
 */

const SVG = 'http://www.w3.org/2000/svg';
/** Unit size in the picture, in its own coordinates (16:9 like a camera). */
const UNIT_W = 16;
const UNIT_H = 9;
const GAP = 1.6;

const svg = (tag, attrs) => {
  const node = document.createElementNS(SVG, tag);
  Object.entries(attrs).forEach(([k, v]) => node.setAttribute(k, String(v)));
  return node;
};

/**
 * A small drawing of a layout: one rectangle per tile, the order cameras fill it.
 * @param {LayoutChoice} choice @param {{ height?: number }} [opts] @returns {SVGSVGElement}
 */
export function layoutFigure(choice, { height = 18 } = {}) {
  const shape = resolveShape(choice) ?? resolveShape('4');
  const w = shape.cols * UNIT_W;
  const h = shape.rows * UNIT_H;
  const fig = svg('svg', {
    class: 'layout-figure', viewBox: `0 0 ${w} ${h}`, height, width: Math.round((height * w) / h),
    'aria-hidden': 'true', focusable: 'false',
  });
  shape.cells.forEach((c) => fig.append(svg('rect', {
    x: c.x * UNIT_W + GAP / 2, y: c.y * UNIT_H + GAP / 2,
    width: c.w * UNIT_W - GAP, height: c.h * UNIT_H - GAP, rx: 1.4,
  })));
  return fig;
}

/** Each drawn layout once, in the order given. */
function distinct(choices) {
  return choices.reduce((list, c) => (isCustom(c) && !list.some((x) => sameChoice(x, c)) ? [...list, c] : list), []);
}

/**
 * Items for the Layout menu.
 * @param {{ current: LayoutChoice, enlarged: boolean, drawn: LayoutChoice[], onPick: (choice: LayoutChoice) => void,
 *   onCustomise: () => void }} opts
 *   drawn: layouts drawn in this browser and those of saved views.
 * @returns {object[]} menu items for openMenu
 */
export function layoutMenuItems({ current, enlarged, drawn, onPick, onCustomise }) {
  const item = (choice) => ({
    label: choiceLabel(choice), figure: layoutFigure(choice), checked: !enlarged && sameChoice(choice, current),
    onSelect: () => onPick(choice),
  });
  const mine = distinct([current, ...drawn]);
  return [
    ...PRESET_IDS.map(item),
    ...(mine.length ? ['separator', { heading: 'Your layouts' }, ...mine.map(item)] : []),
    'separator',
    { label: 'Customise layout…', icon: 'pencil-simple', reason: 'Drag tiles to move them, pull a corner to resize', onSelect: onCustomise },
  ];
}
