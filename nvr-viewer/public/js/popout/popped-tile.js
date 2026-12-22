// What a wall tile shows while its camera plays in a pop-out window: no video (the camera is
// not sent twice), a line saying where it is, and a button to bring it back.
import { el } from '../dom.js';
import { icon } from '../icons.js';

/**
 * @param {string} cameraName @param {() => void} onBringBack @returns {HTMLElement}
 */
export function poppedBlock(cameraName, onBringBack) {
  const back = el('button', {
    className: 'btn btn-sm', attrs: { type: 'button', title: `Close the other window and show ${cameraName} here again` },
    on: { click: (e) => { e.stopPropagation(); onBringBack(); }, dblclick: (e) => e.stopPropagation() },
  }, [icon('corners-in', { size: 14 }), el('span', { text: 'Bring back' })]);
  return el('div', { className: 'tile-state popped' }, [
    icon('app-window', { size: 22 }),
    el('strong', { text: 'Showing in another window' }),
    back,
  ]);
}
