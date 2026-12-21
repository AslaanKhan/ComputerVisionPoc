import { el } from './dom.js';

const VENDOR_LABELS = { private: 'CP Plus / Dahua', dahua: 'CP Plus / Dahua', cpplus: 'CP Plus' };
const vendorLabel = (v) => VENDOR_LABELS[String(v).toLowerCase()] || v;
const macKey = (mac) => String(mac || '').toLowerCase().replace(/-/g, ':');

/** Channels whose camera is this device (same address or same MAC). */
export function channelsUsing(device, cams) {
  return cams.filter((c) => c.address === device.address || (device.mac && macKey(c.mac) === device.mac)).map((c) => c.channel);
}

/** Best channel to suggest for a new camera: the first channel that is off, else the first offline one. */
function suggestedChannel(cams) {
  return (cams.find((c) => !c.enabled) ?? cams.find((c) => c.online === false) ?? cams[0])?.channel;
}

function deviceRow(device, cams, onUse) {
  const using = channelsUsing(device, cams);
  const title = [device.model || 'Unknown camera', device.vendor && device.vendor !== device.model ? vendorLabel(device.vendor) : ''].filter(Boolean).join(' · ');
  const meta = [device.port && `port ${device.port}`, device.mac && `MAC ${device.mac}`].filter(Boolean).join('  ·  ');
  let action;
  if (device.isRecorder) {
    action = el('span', { className: 'chip', text: 'Recorder' });
  } else if (using.length) {
    action = el('span', { className: 'chip found-used', text: `On ${using.map((ch) => `camera ${ch}`).join(', ')}` });
  } else {
    const select = el('select', { className: 'found-ch', attrs: { 'aria-label': `Channel for ${device.address}` } },
      cams.map((c) => el('option', { text: `Camera ${c.channel}${c.enabled ? '' : ' (empty)'}`, attrs: { value: String(c.channel) } })));
    select.value = String(suggestedChannel(cams));
    action = el('span', { className: 'found-use' }, [
      select,
      el('button', { className: 'btn btn-sm', text: 'Use', attrs: { type: 'button' }, on: { click: () => onUse(device, Number(select.value)) } }),
    ]);
  }
  return el('li', { className: 'found-row' }, [
    el('div', { className: 'found-main' }, [
      el('span', { className: 'found-addr mono', text: device.address }),
      el('span', { className: 'found-title', text: title }),
      meta ? el('span', { className: 'found-meta mono', text: meta }) : null,
    ]),
    action,
  ]);
}

/**
 * The "Search network" bar and its results.
 * @param {{ status: 'idle'|'running'|'done'|'error', results: object[], error: string }} search
 * @param {object[]} cams @param {{ onSearch: () => void, onUse: (device: object, channel: number) => void }} handlers
 */
export function searchPanel(search, cams, { onSearch, onUse }) {
  const running = search.status === 'running';
  const status = {
    idle: 'The recorder searches its own network, so this works remotely too.',
    running: 'Searching the recorder\'s network… (about 10 seconds)',
    done: search.results.length ? `Found ${search.results.length} device${search.results.length === 1 ? '' : 's'}.` : 'No devices answered. Check the cameras are powered and on the recorder\'s network.',
    error: search.error,
  }[search.status];
  return el('section', { className: 'cam-search' }, [
    el('div', { className: 'cam-search-bar' }, [
      el('button', {
        className: 'btn btn-sm', text: running ? 'Searching…' : search.status === 'idle' ? 'Search network' : 'Search again',
        attrs: { type: 'button', ...(running ? { disabled: '' } : {}) }, on: { click: onSearch },
      }),
      el('span', { className: `cam-search-status${search.status === 'error' ? ' error' : ''}${running ? ' running' : ''}`, text: status }),
    ]),
    search.status === 'done' && search.results.length
      ? el('ul', { className: 'found-list' }, search.results.map((d) => deviceRow(d, cams, onUse)))
      : null,
  ]);
}
