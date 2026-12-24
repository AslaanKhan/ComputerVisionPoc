// "Find recorders" in the desktop app: what the window says about a device and what is sent to add it. No DOM.
import { brandName, suggestedName } from '../add-copy.js';

const BRANDS = Object.freeze({ hikvision: 'Hikvision', cpplus: 'CP Plus', dahua: 'Dahua' });
const USUAL_PORTS = Object.freeze({ httpPort: '80', rtspPort: '554', sdkPort: '25001' });
const MAX_NAME = 60;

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

/** Whether it can be added now: not one that is in the list already, or that has no password yet. */
export const canPick = (device) => !device.savedAs && !device.needsSetup;

/** Recorders first, with whatever might be one; single cameras apart, since most belong to a recorder. */
export const groupDevices = (devices) => Object.freeze({
  recorders: devices.filter((d) => d.kind !== 'camera'), cameras: devices.filter((d) => d.kind === 'camera'),
});

/** @param {{ from: string, to: string }[]} networks */
export const rangeText = (networks) => networks.map(({ from, to }) => {
  const start = from.slice(0, -1);
  return from.endsWith('.1') && to === `${start}254` ? `${start}x` : `${from} to ${to}`;
}).join(', ');

/** Networks typed by hand, separated by commas or spaces. @param {string} text @returns {string[]} */
export const rangesFrom = (text) => String(text ?? '').split(/[\s,;]+/).filter(Boolean);

/** What is sent to sign in to a device, before its name is known. @param {object} device @param {{ username: string, password: string }} login */
export const testInput = (device, { username, password }) => Object.freeze({
  name: '', host: device.address, ...USUAL_PORTS,
  ...(device.httpPort ? { httpPort: String(device.httpPort) } : {}), ...(device.sdkPort ? { sdkPort: String(device.sdkPort) } : {}),
  useHttps: device.useHttps === true, vendor: device.brand ?? 'auto', registrationId: '', isupKey: '', username, password,
});

/** What is saved, with what the device said about itself. @param {string[]} taken names used already */
export function saveInput(input, info, taken = []) {
  const own = suggestedName(info, input.host);
  const name = taken.includes(own) ? `${own.slice(0, MAX_NAME - input.host.length - 1)} ${input.host}` : own;
  const port = Number(info?.httpPort);
  return Object.freeze({
    ...input, name, ...(brandName(info?.vendor) ? { vendor: info.vendor } : {}),
    ...(Number.isInteger(port) && port > 0 && port <= 65535 ? { httpPort: String(port) } : {}),
    ...(info?.deviceKind === 'camera' ? { deviceKind: 'camera' } : {}),
  });
}
