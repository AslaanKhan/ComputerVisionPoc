// "Found on this network" in the Add window of the desktop app: recorders and cameras to pick from instead
// of typing an address. It only shows them; the person types the login of the one picked.
import { el } from '../dom.js';
import { icon } from '../icons.js';
import { desktopApi } from './desktop-api.js';

const BRANDS = Object.freeze({ hikvision: 'Hikvision', cpplus: 'CP Plus', dahua: 'Dahua' });

/** The two lines of one device. @returns {{ title: string, detail: string }} */
export function foundText(device) {
  const kind = device.kind ?? 'recorder or camera';
  const title = [BRANDS[device.brand] ?? '', device.model || kind].filter(Boolean).join(' ');
  return {
    title: title[0].toUpperCase() + title.slice(1),
    detail: [device.address, device.model && device.kind ? device.kind : '', device.tag ? `serial starts with ${device.tag}` : '',
      device.savedAs ? `added as ${device.savedAs}` : '', device.needsSetup ? 'new: set its password on its own page first' : ''].filter(Boolean).join(' · '),
  };
}

/** The form fields a picked device fills in. A CP Plus recorder is signed in to with its own protocol, once. */
export const formValuesOf = (device) => Object.freeze({
  host: device.address, vendor: device.brand ?? 'auto',
  httpPort: device.httpPort ? String(device.httpPort) : '', useHttps: device.useHttps === true, sdkPort: device.sdkPort ? String(device.sdkPort) : '',
});

const rangeText = (networks) => networks.map(({ from, to }) => `${from} to ${to}`).join(', ');

/**
 * @param {HTMLElement} box
 * @param {{ onPick: (device: object) => void, client?: Pick<typeof desktopApi, 'search'> }} deps
 */
export function createFoundList(box, { onPick, client = desktopApi }) {
  let run = 0;
  let picked = '';
  let last = null;

  const head = (text, again) => el('div', { className: 'add-near-head' }, [
    el('span', { attrs: { role: 'status' } }, [text]),
    again ? el('button', { className: 'btn btn-sm btn-quiet', attrs: { type: 'button' }, on: { click: start } }, [icon('arrows-clockwise', { size: 14 }), 'Search again']) : null,
  ].filter(Boolean));

  function row(device) {
    const { title, detail } = foundText(device);
    const isPicked = device.address === picked;
    return el('li', {}, [el('button', {
      className: `add-near-item${isPicked ? ' is-picked' : ''}`,
      attrs: { type: 'button', 'aria-pressed': String(isPicked), ...(device.savedAs || device.needsSetup ? { disabled: '' } : {}) },
      on: { click: () => { picked = device.address; draw(); onPick(device); } },
    }, [icon(device.kind === 'camera' ? 'video-camera' : 'hard-drives', { size: 18 }), el('span', { className: 'add-near-text' }, [el('strong', { text: title }), el('small', { text: detail })])])]);
  }

  function draw() {
    if (!last) return;
    const { devices, networks } = last;
    if (!networks.length) { box.replaceChildren(head("This PC isn't on a network that can be searched. Type the address below.", true)); return; }
    if (!devices.length) { box.replaceChildren(head(`Nothing found at ${rangeText(networks)}. Check that the recorder is on and on this network, or type its address below.`, true)); return; }
    box.replaceChildren(head('Found on this network', true), el('ul', { className: 'add-near-list' }, devices.map(row)));
  }

  async function start() {
    const mine = ++run;
    picked = '';
    last = null;
    box.replaceChildren(el('div', { className: 'add-near-head' }, [el('span', { className: 'add-spinner', attrs: { 'aria-hidden': 'true' } }), el('span', { attrs: { role: 'status' }, text: 'Looking for recorders and cameras on this network…' })]));
    try {
      const got = await client.search();
      if (mine !== run) return;
      last = got;
      draw();
    } catch (err) {
      if (mine === run) box.replaceChildren(head(`The search didn't work: ${err.message}`, true));
    }
  }

  return Object.freeze({
    start,
    /** The window closed: a late answer is dropped. */
    stop() { run += 1; },
    /** The address was changed by hand. @returns {boolean} whether a device was picked before */
    unpick() { const was = Boolean(picked); picked = ''; if (was) draw(); return was; },
  });
}
