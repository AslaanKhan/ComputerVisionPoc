/**
 * Draws a QR code as SVG, with the vendored qrcode-generator (MIT, public/vendor/qrcode-generator,
 * see its NOTICE.txt). Everything happens in the browser: no network call.
 */
import qrcode from '../vendor/qrcode-generator/qrcode.mjs';

/** The white border a reader needs around the code (the standard asks for 4 modules). */
export const QUIET_MODULES = 4;
const MAX_TEXT = 1024;
const SVG_NS = 'http://www.w3.org/2000/svg';

/**
 * The code's dark modules, shifted by the quiet border, and one SVG path drawing them.
 * @param {string} text @returns {{ size: number, cells: [number, number][], d: string }}
 */
export function qrPathData(text) {
  const value = String(text ?? '');
  if (!value) throw new Error('There is no link to draw.');
  if (value.length > MAX_TEXT) throw new Error('The link is too long for a QR code.');
  const qr = qrcode(0, 'M'); // 0: the smallest version that fits; M: survives a little glare
  qr.addData(value);
  qr.make();
  const count = qr.getModuleCount();
  const cells = [];
  for (let row = 0; row < count; row += 1) {
    for (let col = 0; col < count; col += 1) {
      if (qr.isDark(row, col)) cells.push([row + QUIET_MODULES, col + QUIET_MODULES]);
    }
  }
  const d = cells.map(([row, col]) => `M${col} ${row}h1v1h-1z`).join('');
  return { size: count + QUIET_MODULES * 2, cells, d };
}

/**
 * The code as an <svg> image: dark on white whatever the theme, so phones read it.
 * @param {string} text @param {{ label: string }} opts  label: what the image shows, for screen readers
 * @returns {SVGSVGElement}
 */
export function qrSvg(text, { label }) {
  const { size, d } = qrPathData(text);
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', `0 0 ${size} ${size}`);
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', label);
  svg.setAttribute('shape-rendering', 'crispEdges');
  svg.setAttribute('class', 'qr-code');
  const back = document.createElementNS(SVG_NS, 'rect');
  back.setAttribute('width', String(size));
  back.setAttribute('height', String(size));
  back.setAttribute('fill', '#fff');
  const dark = document.createElementNS(SVG_NS, 'path');
  dark.setAttribute('d', d);
  dark.setAttribute('fill', '#000');
  svg.append(back, dark);
  return svg;
}
