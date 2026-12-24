// "Find recorders": a window of the desktop app that looks for recorders and cameras, lets the person tick one
// or several, and adds them with one login (or one each). A login is tried once per device, never again by
// itself: several wrong tries lock a recorder's user.
import { api } from '../api.js';
import { cameraCountText, explainError, LOCK_WARNING } from '../add-copy.js';
import { el } from '../dom.js';
import { icon } from '../icons.js';
import { oneAtATime, uniqueId } from '../dialog-helpers.js';
import { desktopApi } from './desktop-api.js';
import { canPick, foundText, groupDevices, rangesFrom, rangeText, saveInput, testInput } from './find-model.js';

/** The other networks searched last, so they are typed once on this PC. */
const RANGES_KEY = 'nvr-find-ranges';
const gate = oneAtATime();

const remembered = () => { try { return localStorage.getItem(RANGES_KEY) ?? ''; } catch { return ''; } };
const remember = (text) => { try { localStorage.setItem(RANGES_KEY, text); } catch { /* it is typed again next time */ } };

const button = (text, className, onClick, attrs = {}) => el('button', { className: `btn ${className}`, text, attrs: { type: 'button', ...attrs }, on: { click: onClick } });
const spinner = () => el('span', { className: 'add-spinner', attrs: { 'aria-hidden': 'true' } });
const working = (text) => el('p', { className: 'publish-working', attrs: { role: 'status' } }, [spinner(), el('span', { text })]);
const problem = (text) => el('p', { className: 'notice error', attrs: { role: 'alert' }, text });
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

function field(label, attrs, value = '') {
  const id = uniqueId('find-field');
  const input = el('input', { attrs: { id, autocomplete: 'off', spellcheck: 'false', ...attrs } });
  input.value = value;
  return { input, node: el('div', { className: 'field' }, [el('label', { text: label, attrs: { for: id } }), input]) };
}
const loginFields = () => ({ user: field('User name', { maxlength: '32' }), pass: field('Password', { type: 'password', maxlength: '64', autocomplete: 'new-password' }) });
const loginOf = ({ user, pass }) => ({ username: user.input.value.trim(), password: pass.input.value });
const isFilled = (login) => Boolean(login.username && login.password);

/**
 * @param {{ onSaved?: (nvr: object) => void, client?: Pick<typeof desktopApi, 'search'>,
 *   recorders?: Pick<typeof api, 'testNvr'|'addNvr'> }} [deps]  onSaved: called for each one added
 * @returns {Promise<number>} how many were added, once the window is closed
 */
export function openFind({ onSaved = () => {}, client = desktopApi, recorders = api } = {}) {
  return gate(() => new Promise((resolve) => {
    const titleId = uniqueId('find-title');
    const body = el('div', { className: 'publish-body' });
    const actions = el('div', { className: 'dialog-actions' });
    const title = el('h2', { text: 'Find recorders', attrs: { id: titleId } });
    const dialog = el('dialog', { className: 'confirm-dialog find-dialog', attrs: { 'aria-labelledby': titleId } }, [el('div', { className: 'dialog-body' }, [title, body, actions])]);
    let isOpen = true;
    let run = 0; // a late answer of an earlier search is dropped
    let added = 0;
    let current = null; // the adding that is going on
    let found = null; // the last search: { devices, networks }
    let picked = new Set(); // addresses

    const show = (nodes, buttons) => { if (isOpen) { body.replaceChildren(...nodes); actions.replaceChildren(...buttons); } };
    const close = () => dialog.close();
    const closeButton = (text = 'Cancel') => button(text, 'btn-quiet', close);

    /** The box for another network, with its search button. */
    function rangeBox() {
      const { input, node } = field('Also search another network', { placeholder: '192.168.3.x', inputmode: 'url' }, remembered());
      const go = () => { remember(input.value.trim()); search(); };
      input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); go(); } });
      return el('div', { className: 'find-range' }, [
        node, button('Search again', '', go),
        el('small', { text: 'Only needed when a recorder is missing: the networks on your own router are searched already. Type how its addresses begin, for example 192.168.3.x.' }),
      ]);
    }

    async function search() {
      const mine = ++run;
      const ranges = rangesFrom(remembered());
      found = null;
      picked = new Set();
      show([working(`Looking for recorders and cameras on this network and the others on your router${ranges.length ? `, and on ${ranges.join(', ')}` : ''}. This can take half a minute.`)], [closeButton()]);
      try {
        const got = await client.search(ranges);
        if (mine !== run) return;
        found = got;
        showFound();
      } catch (err) {
        if (mine === run) show([problem(`The search didn't work: ${err.message}`), rangeBox()], [closeButton('Close')]);
      }
    }

    function deviceRow(device, onChange) {
      const { title: name, detail } = foundText(device);
      const box = el('input', { attrs: { type: 'checkbox', ...(canPick(device) ? {} : { disabled: '' }) } });
      box.checked = picked.has(device.address);
      box.addEventListener('change', () => {
        picked = new Set(box.checked ? [...picked, device.address] : [...picked].filter((a) => a !== device.address));
        onChange();
      });
      const row = el('label', { className: `find-item${canPick(device) ? '' : ' is-off'}` }, [
        box, icon(device.kind === 'camera' ? 'video-camera' : 'hard-drives', { size: 18 }),
        el('span', { className: 'find-text' }, [el('strong', { text: name }), el('small', { text: detail })]),
      ]);
      return { row, sync: () => { box.checked = picked.has(device.address); } };
    }

    function showFound() {
      const { devices, networks, isPartial } = found;
      const searched = networks.length ? `Searched ${rangeText(networks)}.${isPartial ? ' Some addresses were too slow to answer, so a device may be missing. Search again to look once more.' : ''}` : "This PC isn't on a network that can be searched.";
      if (!devices.length) {
        show([el('p', { text: `No recorder or camera answered. ${searched}`, attrs: { role: 'status' } }), rangeBox()], [closeButton('Close')]);
        return;
      }
      const next = button('Continue', 'btn-primary', () => showLogin(devices.filter((d) => picked.has(d.address))));
      const all = button('', 'btn-quiet btn-sm', () => {
        const can = devices.filter(canPick).map((d) => d.address);
        picked = new Set(picked.size === can.length ? [] : can);
        sync();
      });
      const rows = [];
      const sync = () => {
        next.disabled = picked.size === 0;
        next.textContent = picked.size ? `Continue with ${picked.size}` : 'Continue';
        const can = devices.filter(canPick).length;
        all.hidden = can < 2;
        all.textContent = picked.size === can ? 'Clear' : 'Select all';
        rows.forEach((r) => r.sync());
      };
      const group = (heading, list, note) => {
        if (!list.length) return [];
        const made = list.map((d) => deviceRow(d, sync));
        rows.push(...made);
        return [el('h3', { text: heading }), ...(note ? [el('p', { className: 'muted', text: note })] : []), el('ul', { className: 'find-list' }, made.map(({ row }) => el('li', {}, [row])))];
      };
      const { recorders: first, cameras } = groupDevices(devices);
      show([
        el('div', { className: 'find-head' }, [el('span', { attrs: { role: 'status' }, text: `${plural(devices.length, 'device', 'devices')} found. Tick the ones to add.` }), all]),
        el('div', { className: 'find-scroll' }, [
          ...group('Recorders', first, first.some((d) => !d.kind) ? 'Some may turn out to be a single camera.' : ''),
          ...group('Cameras', cameras, 'A camera that is on a recorder comes with the recorder, so it need not be added by itself.'),
        ]),
        rangeBox(), el('p', { className: 'muted', text: searched }),
      ], [closeButton(), next]);
      sync();
    }

    /** One login for all of them, or one each. @param {object[]} devices @param {string} [message] */
    function showLogin(devices, message = '') {
      const shared = loginFields();
      const each = devices.map((device) => ({ device, ...loginFields() }));
      const differ = el('input', { attrs: { type: 'checkbox' } });
      const oneBox = el('div', { className: 'form-grid' }, [shared.user.node, shared.pass.node]);
      const eachBox = el('div', { className: 'find-logins' }, each.map(({ device, user, pass }) => el('fieldset', {}, [
        el('legend', { text: `${foundText(device).title} · ${device.address}` }), el('div', { className: 'form-grid' }, [user.node, pass.node]),
      ])));
      const logins = () => each.map((e) => ({ device: e.device, login: loginOf(differ.checked ? e : shared) }));
      const go = button(devices.length === 1 ? 'Add it' : `Add ${devices.length}`, 'btn-primary', () => { current = addAll(logins()); });
      const sync = () => {
        oneBox.hidden = differ.checked;
        eachBox.hidden = !differ.checked;
        go.disabled = !logins().every(({ login }) => isFilled(login));
      };
      [shared, ...each].flatMap(({ user, pass }) => [user.input, pass.input]).forEach((input) => {
        input.addEventListener('input', sync);
        input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !go.disabled) { e.preventDefault(); go.click(); } });
      });
      differ.addEventListener('change', sync);
      show([
        ...(message ? [problem(message)] : []),
        el('p', { text: devices.length === 1 ? `Type the login of ${foundText(devices[0]).title} at ${devices[0].address}, the one used on its own screen or page.` : 'Type the login used on their own screen or page.' }),
        ...(devices.length > 1 ? [el('ul', { className: 'publish-list' }, devices.map((d) => el('li', { text: `${foundText(d).title} · ${d.address}` })))] : []),
        oneBox, eachBox,
        ...(devices.length > 1 ? [el('label', { className: 'check' }, [differ, el('span', { text: 'They have different logins' })])] : []),
        el('p', { className: 'muted', text: `Each is tried once. ${LOCK_WARNING}` }),
      ], [button('Back', 'btn-quiet', showFound), go]);
      sync();
      shared.user.input.focus();
    }

    /** Adds them one after another, saying beside each how it went. */
    async function addAll(work) {
      const failed = [];
      const names = [];
      const lines = work.map(({ device }) => {
        const mark = el('span', { className: 'find-mark' });
        const state = el('small', { text: 'Waiting' });
        const row = el('li', { className: 'find-item' }, [mark, el('span', { className: 'find-text' }, [el('strong', { text: `${foundText(device).title} · ${device.address}` }), state])]);
        return { row, say: (text, kind) => { state.textContent = text; row.className = `find-item is-${kind}`; mark.replaceChildren(kind === 'busy' ? spinner() : icon(kind === 'ok' ? 'check-circle' : 'warning', { size: 18 })); } };
      });
      show([el('ul', { className: 'find-list find-scroll', attrs: { 'aria-live': 'polite' } }, lines.map((l) => l.row))], [closeButton('Close')]);
      for (const [i, { device, login }] of work.entries()) {
        if (!isOpen) return;
        lines[i].say('Signing in…', 'busy');
        try {
          const input = testInput(device, login);
          const info = await recorders.testNvr(input);
          if (!isOpen) return; // closed meanwhile: not wanted any more
          const saved = await recorders.addNvr(saveInput(input, info, names));
          names.push(saved.name);
          added += 1;
          onSaved(saved);
          lines[i].say([`Added as ${saved.name}`, info?.deviceKind === 'camera' ? '' : cameraCountText(info?.cameraCount)].filter(Boolean).join(' · '), 'ok');
          found = { ...found, devices: found.devices.map((d) => (d.address === device.address ? { ...d, savedAs: saved.name } : d)) };
          picked = new Set([...picked].filter((a) => a !== device.address));
        } catch (err) {
          failed.push(device);
          const { title: what } = explainError(err, { address: device.address });
          lines[i].say(what, 'wrong');
        }
      }
      if (!isOpen) return;
      const retry = failed.length ? [button(failed.length === 1 ? 'Try that one again' : `Try ${failed.length} again`, '', () => showLogin(failed))] : [];
      actions.replaceChildren(button('Back to the list', 'btn-quiet', showFound), ...retry, button('Done', 'btn-primary', close));
    }

    // Done only when the device being added is: opened again before that, the window would offer it a second time.
    dialog.addEventListener('close', () => { isOpen = false; run += 1; dialog.remove(); Promise.resolve(current).finally(() => resolve(added)); });
    document.body.append(dialog);
    dialog.showModal();
    search();
  }));
}
