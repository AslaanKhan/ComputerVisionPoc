/**
 * "Scan QR code" in the Add-recorder dialog: scans, reads the code (qr-parse.js) and fills in the
 * form for a recorder at another site. It only fills fields: the person checks them and presses
 * Save; nothing is ever saved from a scan alone. The form's own change and input events run, so
 * the dialog shows the right brand, fields and setup steps.
 */
import { el } from './dom.js';
import { icon } from './icons.js';
import { openQrScanner } from './qr-scan.js';
import { parseRecorderQr, suggestedQrName } from './qr-parse.js';
import { accessFlags, scanSummary } from './qr-scan-copy.js';
import { readRemoteAccess } from './add-api.js';

/** Raw code text is shown up to this length (it is already capped by qr-parse.js). */
const RAW_SHOWN = 240;

/** Ticks a radio and lets the dialog hear it, as if the person had clicked it. */
function choose(form, name, value) {
  const radio = form.querySelector(`input[name="${name}"][value="${value}"]`);
  if (!radio || radio.checked) return;
  radio.checked = true;
  radio.dispatchEvent(new Event('change', { bubbles: true }));
}

/**
 * Fills the form from a read code: at another site, its brand, the serial as Recorder ID, and a
 * name unless the person typed one (a name an earlier scan filled in is replaced).
 * @returns {string} the name filled in by this scan ('' when the person's own name was kept)
 */
function fillFromCode(form, { brand, serial, model }, lastAutoName) {
  choose(form, 'where', 'remote');
  if (brand) choose(form, 'remoteBrand', brand);
  const id = form.elements.registrationId;
  id.value = serial;
  id.dispatchEvent(new Event('input', { bubbles: true }));
  const name = form.elements.name;
  const typed = name.value.trim() && name.value !== lastAutoName;
  if (!typed) name.value = suggestedQrName({ brand, serial, model });
  id.focus();
  return typed ? '' : name.value;
}

function rawBlock(raw) {
  if (!raw) return null;
  const shown = raw.length > RAW_SHOWN ? `${raw.slice(0, RAW_SHOWN)}…` : raw;
  return el('details', { className: 'add-scan-raw' }, [el('summary', { text: 'What the code says' }), el('pre', { text: shown })]);
}

/**
 * Wires the scan button and the result box of the Add-recorder dialog.
 * @param {{ form: HTMLFormElement, button: HTMLButtonElement, box: HTMLElement }} ui
 */
export function wireQrScan({ form, button, box }) {
  let autoName = '';
  let access = {}; // whether this app takes ISUP / Auto Connect, read at each scan
  let session = 0; // bumps when the dialog opens again, so a late scan is dropped
  const clear = () => { box.hidden = true; box.replaceChildren(); autoName = ''; session += 1; };
  const fill = (parsed) => { autoName = fillFromCode(form, parsed, autoName); };

  function show(parsed) {
    const summary = scanSummary(parsed, access);
    const pick = summary.candidates.length ? el('div', { className: 'add-scan-pick', attrs: { role: 'group', 'aria-label': 'Parts of the code' } },
      summary.candidates.map((part) => el('button', {
        className: 'btn btn-sm mono', text: part, attrs: { type: 'button' },
        on: { click: () => { fill({ brand: null, serial: part, model: '' }); show({ ...parsed, serial: part, brand: null, confidence: 'inferred' }); } },
      }))) : null;
    const rows = summary.rows.length ? el('dl', { className: 'facts add-scan-facts' }, summary.rows.flatMap(([label, value]) => [
      el('dt', { text: label }), el('dd', { className: label === 'Brand' ? '' : 'mono', text: value }),
    ])) : null;
    box.className = `add-scan-result ${summary.kind}`;
    box.replaceChildren(...[
      el('div', { className: 'add-scan-head' }, [icon(summary.kind === 'found' ? 'check-circle' : 'info', { size: 16 }), el('strong', { text: summary.title })]),
      rows, pick,
      el('ul', { className: 'add-scan-notes' }, summary.notes.map((note) => el('li', { text: note }))),
      summary.kind === 'found' ? null : rawBlock(summary.raw),
    ].filter(Boolean)); // replaceChildren would show a null as the text "null"
    box.hidden = false;
  }

  button.addEventListener('click', async () => {
    const started = session;
    const accessRead = readRemoteAccess();
    const text = await openQrScanner({ returnFocus: button });
    access = accessFlags(await accessRead);
    if (text === null || started !== session) return;
    const parsed = parseRecorderQr(text);
    if (parsed.serial) fill(parsed);
    show(parsed);
  });
  form.addEventListener('reset', clear); // the dialog resets the form each time it opens
  clear();
}
