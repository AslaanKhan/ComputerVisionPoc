// Turns the Motion lab on and off. Small on purpose: the lab itself (and its object model) is only
// loaded the first time someone turns it on.

let on = false;
let lab = null;
const listeners = new Set();

export const isLabOn = () => on;

/** @param {(on: boolean) => void} fn @returns {() => void} unsubscribe */
export function onLabChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** @param {boolean} next */
export async function setLabOn(next) {
  if (next === on) return;
  on = next;
  listeners.forEach((fn) => fn(on));
  if (!on) { lab?.stopLab(); return; }
  try {
    lab ??= await import('./motion-lab.js');
  } catch {
    on = false;
    listeners.forEach((fn) => fn(on));
    return;
  }
  if (on) lab.startLab({ onClose: () => setLabOn(false) }); // still wanted after loading
}
