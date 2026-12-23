import { api } from './api.js';
import {
  cameraCountText, describeFound, explainError, FIELD_MESSAGES, fieldErrorsFromDetails, suggestedName,
} from './add-copy.js';
import {
  clearFieldError, clearFieldErrors, fillForm, makeIsupKey, needsPasswordAgain, readInput, showFieldErrors, syncHttpsPort,
  tidyAddress, validateInput, whereOf,
} from './add-fields.js';
import { updateNvr } from './add-api.js';
import { renderFound, renderResult, renderSetup } from './add-render.js';
import { wireQrScan } from './qr-scan-apply.js';
import { appInfoFrom, loadAppInfo } from './app-info.js';
import { createFoundList, formValuesOf } from './desktop/found-list.js';

const AUTO_CLOSE_MS = 1800;
// brand: which recorder "at another site" (CP Plus logs in; Hikvision uses an ISUP key), or
// null for an edited one saved without a brand: the person picks it, since a wrong guess would
// drop a CP Plus login. isupOn: this app takes Hikvision ISUP connections.
const INITIAL = Object.freeze({
  mode: 'add', step: 'connect', where: 'local', found: null, busy: false, editId: null, editKind: null,
  brand: 'cpplus', isupOn: false, hasKey: false, saved: null,
});
const KEY_HELP = Object.freeze({
  add: 'Works like a password for the recorder: 8 to 32 characters, no spaces. Type the same key on the recorder.',
  saved: 'A key is saved. Leave empty to keep it, or type a new one and set the same key on the recorder.',
  shared: "No key is saved for this recorder; it uses the app's shared key, if your installer set one. Type a key to give it its own.",
});
const STEP_LABELS = Object.freeze({ connect: 'Step 1 of 2 · Connect', name: 'Step 2 of 2 · Name it' });

/** Looks up the dialog's elements once. */
function queryUi() {
  const $ = (id) => document.getElementById(id);
  return Object.freeze({
    dialog: $('nvr-dialog'), form: $('nvr-form'), result: $('test-result'),
    title: $('dialog-title'), stepLabel: $('add-step-label'),
    connect: $('add-step-connect'), name: $('add-step-name'), done: $('add-step-done'),
    found: $('add-found'), advanced: $('add-advanced'), lockNote: $('add-lock-note'), passHelp: $('f-pass-help'),
    doneTitle: $('add-done-title'), doneText: $('add-done-text'),
    setupHosts: document.querySelectorAll('#nvr-form [data-setup="host"]'), setupPort: $('add-setup-port'),
    setupIsupPort: $('add-setup-isup-port'), brandPick: $('add-brand'), keyHelp: $('f-isup-key-help'),
    makeKey: $('add-make-key'), brandHelp: $('add-brand-help'),
    primary: $('add-primary'), back: $('add-back'), skip: $('add-skip'), check: $('add-check'),
    localHelp: $('add-local-help'), remoteHelp: $('add-remote-help'), desktopHint: $('add-desktop-hint'), desktopLink: $('add-desktop-link'), near: $('add-near'), place: $('add-place'),
    cancel: $('cancel-btn'), close: $('close-btn'), scan: $('add-scan-btn'), scanResult: $('add-scan-result'),
  });
}

/**
 * The brand to show for a recorder at another site: its saved one, CP Plus for a new one,
 * and none (the person picks) for one saved without a brand.
 * @param {object|null} nvr @param {'local'|'remote'} where @returns {'cpplus'|'hikvision'|null}
 */
function brandOf(nvr, where) {
  if (!nvr || where !== 'remote') return 'cpplus';
  if (nvr.vendor === 'hikvision') return 'hikvision';
  return nvr.vendor === 'cpplus' ? 'cpplus' : null;
}

/**
 * Wires the "Add recorder" dialog: a two-step flow (Connect, Name it) for adding,
 * and a single page for editing a saved recorder.
 * @param {{ onSaved: (nvr: object) => void }} handlers
 * @returns {{ open: (nvr?: object|null) => void }}
 */
export function createNvrDialog({ onSaved }) {
  const ui = queryUi();
  const { form } = ui;
  let state = INITIAL;
  let info = appInfoFrom(null);
  let run = 0; // bumps on open/close so late answers from an old attempt are ignored
  let closeTimer = null;
  const near = createFoundList(ui.near, { onPick: useFound });

  const isEdit = () => state.mode === 'edit';
  const isIsupMode = () => state.where === 'remote' && state.brand === 'hikvision';
  const sectionVisible = (step) => (step === 'done' ? state.step === 'done'
    : state.step !== 'done' && (isEdit() || state.step === step));

  function render(prevStep) {
    const { step, where, busy } = state;
    ui.title.textContent = isEdit() ? (state.editKind === 'camera' ? 'Edit camera' : 'Edit recorder') : 'Add a recorder or camera';
    ui.stepLabel.textContent = STEP_LABELS[step] ?? '';
    ui.stepLabel.hidden = isEdit() || !STEP_LABELS[step];
    [['connect', ui.connect], ['name', ui.name], ['done', ui.done]].forEach(([key, section]) => {
      section.hidden = !sectionVisible(key);
      // Only a real step change plays the entrance; animationend takes the class off again.
      if (key === step && prevStep !== undefined && prevStep !== step) section.classList.add('add-step-in');
    });
    form.querySelectorAll('[data-where]').forEach((node) => { node.hidden = node.dataset.where !== where; });
    form.querySelectorAll('[data-add-only]').forEach((node) => { node.hidden = isEdit(); }); // e.g. Scan QR code
    // The recorder's own steps stand beside the form, so the dialog needs two columns.
    ui.dialog.classList.toggle('is-wide', where === 'remote' && sectionVisible('connect'));
    renderPlaces();
    renderBrand();
    ui.found.hidden = !(state.found && step === 'name' && !isEdit());
    ui.passHelp.hidden = !isEdit();
    ui.passHelp.textContent = isEdit() ? 'Leave empty to keep the saved password (only while the address stays the same). Type it to check the connection.' : '';
    ui.back.hidden = !(step === 'name' && !isEdit());
    ui.cancel.hidden = step === 'done';
    ui.skip.hidden = !(step === 'connect' && !isEdit() && where === 'local' && ui.advanced.open);
    ui.check.hidden = !(isEdit() && where === 'local' && step !== 'done');
    ui.primary.textContent = primaryLabel();
    [ui.primary, ui.back, ui.skip, ui.check, ui.scan].forEach((b) => { b.disabled = busy; });
    form.setAttribute('aria-busy', String(busy));
  }

  /** Which of the two places can be picked: not "this network" on a server on the internet (the desktop app can). */
  function renderPlaces() {
    const offered = { local: info.localRecorders || state.where === 'local', remote: !info.desktop || info.desktop.canAddToServer || state.where === 'remote' };
    form.querySelectorAll('input[name="where"]').forEach((radio) => { radio.closest('.add-choice').hidden = !offered[radio.value]; });
    // One place on offer is no choice to make.
    ui.place.hidden = !(offered.local && offered.remote);
    ui.desktopHint.hidden = info.localRecorders || isEdit();
    ui.near.hidden = !info.desktop || isEdit() || state.where !== 'local';
    // The code gives a Recorder ID, which only matters for one that connects to the server.
    if (info.desktop && state.where === 'local') ui.scan.closest('.add-scan').hidden = true;
    if (!info.desktop) return;
    ui.localHelp.textContent = 'Straight to this PC, and kept only on it';
    ui.remoteHelp.textContent = 'It connects to our server, for everyone allowed';
  }

  /** Fills in everything but the login; picking another address by hand starts from the usual values again. */
  function useFound(device) {
    fillFound(formValuesOf(device));
    clearFieldErrors(form);
    hideResult();
    setState({ found: null });
    form.elements[form.elements.username.value ? 'password' : 'username'].focus();
  }
  function fillFound({ host, vendor, httpPort, useHttps, sdkPort }) {
    const { elements } = form;
    if (host !== undefined) elements.host.value = host;
    applyVendor(vendor);
    elements.httpPort.value = httpPort || elements.httpPort.defaultValue;
    elements.sdkPort.value = sdkPort || elements.sdkPort.defaultValue;
    elements.useHttps.checked = useHttps;
  }

  /** Learns once where this page runs; a new recorder then starts at a place that is offered. */
  async function loadInfo() {
    const token = run;
    info = await loadAppInfo();
    if (token !== run) return;
    if (info.desktop && !isEdit()) near.start();
    if (!isEdit() && state.where === 'local' && !info.localRecorders) {
      form.elements.where.value = 'remote';
      setState({ where: 'remote' });
      loadSetup();
      focusStep();
    } else render(state.step);
  }

  /** Brand choice, login or ISUP key, and the matching setup steps, for a recorder at another site. */
  function renderBrand() {
    const isup = isIsupMode();
    const unpicked = state.where === 'remote' && !state.brand;
    form.querySelectorAll('input[name="remoteBrand"]').forEach((radio) => { radio.checked = radio.value === state.brand; });
    // Without ISUP there is only CP Plus to pick, unless the recorder was saved as Hikvision
    // or without a brand.
    ui.brandPick.hidden = !(state.where === 'remote' && (state.isupOn || state.brand !== 'cpplus'));
    ui.brandHelp.hidden = !unpicked;
    form.querySelectorAll('[data-login]').forEach((node) => { node.hidden = isup || unpicked; });
    form.querySelectorAll('[data-isup]').forEach((node) => { node.hidden = !isup; });
    form.querySelectorAll('[data-brand]').forEach((node) => { node.hidden = node.dataset.brand !== state.brand; });
    if (isup || unpicked) ui.lockNote.hidden = true;
    else if (ui.result.hidden) ui.lockNote.hidden = false;
    const keyHelp = !isEdit() ? 'add' : state.hasKey ? 'saved' : 'shared';
    ui.keyHelp.textContent = KEY_HELP[keyHelp];
    form.elements.isupKey.placeholder = isEdit() && state.hasKey ? 'Saved · leave empty to keep it' : '';
  }

  /** Fills the setup steps and learns whether this app takes Hikvision (ISUP) recorders. */
  async function loadSetup() {
    const token = run;
    const isupOn = await renderSetup(ui);
    if (token !== run) return;
    setState({ isupOn });
  }

  function primaryLabel() {
    if (state.step === 'done') return 'Done';
    if (isEdit()) return 'Save changes';
    if (state.step === 'name') return state.found?.deviceKind === 'camera' ? 'Save camera' : 'Save recorder';
    return state.where === 'local' ? 'Find it' : 'Continue';
  }

  const setState = (patch) => {
    const prevStep = state.step;
    state = Object.freeze({ ...state, ...patch });
    render(prevStep);
  };

  const hideResult = () => { ui.result.hidden = true; ui.lockNote.hidden = isIsupMode(); };

  function focusStep() {
    if (state.step === 'done') { ui.primary.focus(); return; }
    if (state.step === 'name') { form.elements.name.focus(); form.elements.name.select(); return; }
    (state.where === 'remote' ? form.elements.registrationId : form.elements.host).focus();
  }

  /** Shows browser-side problems inline; returns false when there were any. */
  function checkFields(opts) {
    if (state.where === 'remote' && !state.brand) {
      ui.brandHelp.classList.add('field-error');
      hideResult();
      form.querySelector('input[name="remoteBrand"]').focus();
      return false;
    }
    const errors = validateInput(form, state.where, opts);
    const first = showFieldErrors(form, errors);
    if (!first) return true;
    hideResult();
    revealField(first);
    return false;
  }

  /** Opens Advanced or goes back to step 1 when the field to fix is hidden there, then focuses it. */
  function revealField(field) {
    if (ui.advanced.contains(field)) ui.advanced.open = true;
    if (ui.connect.contains(field) && !sectionVisible('connect')) setState({ step: 'connect' });
    field.focus();
  }

  function showError(err) {
    if (err?.code === 'VALIDATION') {
      const { fields, other } = fieldErrorsFromDetails(err.details);
      const first = showFieldErrors(form, fields);
      renderResult(ui.result, 'error', 'Please check the highlighted details.', other);
      if (first) revealField(first);
      return;
    }
    const address = state.where === 'local' ? readInput(form, 'local').host : '';
    const { title, tips, isLoginProblem } = explainError(err, { address });
    renderResult(ui.result, 'error', title, tips);
    ui.lockNote.hidden = isLoginProblem || isIsupMode(); // the tips already carry the lock warning
  }

  /** Runs one server call with calm progress; never retries on its own. */
  async function withBusy(pendingTitle, pendingNote, task) {
    const token = ++run;
    setState({ busy: true });
    renderResult(ui.result, 'pending', pendingTitle, pendingNote ? [pendingNote] : []);
    try {
      await task(token);
    } catch (err) {
      if (token === run) showError(err);
    } finally {
      if (token === run) setState({ busy: false });
    }
  }

  const applyVendor = (vendor) => {
    const select = form.elements.vendor;
    if ([...select.options].some((o) => o.value === vendor)) select.value = vendor;
  };

  function findRecorder() {
    if (!checkFields()) return;
    tidyAddress(form);
    const input = readInput(form, 'local');
    return withBusy(`Looking for your recorder at ${input.host}…`, 'This usually takes a few seconds.', async (token) => {
      const info = await api.testNvr(input);
      if (token !== run) return;
      applyVendor(info?.vendor);
      const webPort = Number(info?.httpPort);
      if (Number.isInteger(webPort) && webPort > 0 && webPort <= 65535) form.elements.httpPort.value = String(webPort);
      form.elements.name.value = suggestedName(info, input.host);
      hideResult();
      renderFound(ui.found, info ?? {}, input.host);
      setState({ step: 'name', found: info ?? {} });
      focusStep();
    });
  }

  function goToName() {
    if (!checkFields()) return;
    if (state.where === 'local') tidyAddress(form);
    const input = readInput(form, state.where);
    if (!form.elements.name.value.trim()) form.elements.name.value = suggestedName(null, input.host || input.registrationId);
    hideResult();
    setState({ step: 'name', found: null });
    focusStep();
  }

  function showDone(saved, { title }) {
    const remote = state.where === 'remote';
    ui.doneTitle.textContent = title;
    ui.doneText.textContent = remote
      ? `"${saved.name}" will show its cameras as soon as the recorder connects to ${info.desktop ? 'our server' : 'this app'}. That can take a minute after you turn the setting on.`
      : isEdit() ? `"${saved.name}" is up to date.` : `"${saved.name}" is now in your list${info.desktop ? ', on this PC only' : ''}.`;
    hideResult();
    setState({ step: 'done', busy: false });
    focusStep();
    if (!remote) closeTimer = setTimeout(close, AUTO_CLOSE_MS);
  }

  function saveRecorder() {
    if (!checkFields({ includeName: true })) return;
    const isCamera = state.found?.deviceKind === 'camera';
    const input = { ...readInput(form, state.where), ...(isCamera ? { deviceKind: 'camera' } : {}) };
    const count = isCamera ? '' : cameraCountText(state.found?.cameraCount);
    const title = isCamera ? 'Camera added' : count ? `Recorder added — ${count}` : 'Recorder added';
    return withBusy('Saving…', '', async (token) => {
      const saved = await api.addNvr(input);
      onSaved(saved);
      if (token === run) showDone(saved, { title });
    });
  }

  function saveChanges() {
    if (!checkFields({ includeName: true, passwordOptional: true, keyOptional: true })) return;
    if (state.where === 'local') tidyAddress(form);
    const input = readInput(form, state.where);
    if (needsPasswordAgain(state.saved, input)) {
      hideResult();
      const field = showFieldErrors(form, { password: FIELD_MESSAGES.passwordAgain });
      if (field) revealField(field);
      return;
    }
    return withBusy('Saving changes…', '', async (token) => {
      const saved = await updateNvr(state.editId, input);
      onSaved(saved);
      if (token === run) showDone(saved, { title: 'Changes saved' });
    });
  }

  function checkConnection() {
    if (!checkFields()) return;
    tidyAddress(form);
    const input = readInput(form, 'local');
    return withBusy(`Checking the recorder at ${input.host}…`, 'This usually takes a few seconds.', async (token) => {
      const info = await api.testNvr(input);
      if (token !== run) return;
      const { title, detail } = describeFound(info ?? {});
      renderResult(ui.result, 'success', title, detail ? [detail] : []);
    });
  }

  function primaryAction() {
    if (state.busy) return;
    if (state.step === 'done') { close(); return; }
    if (isEdit()) { saveChanges(); return; }
    if (state.step === 'name') { saveRecorder(); return; }
    if (state.where === 'local') findRecorder(); else goToName();
  }

  function close() {
    clearTimeout(closeTimer);
    run += 1;
    if (ui.dialog.open) ui.dialog.close();
  }

  form.addEventListener('submit', (e) => { e.preventDefault(); primaryAction(); });
  wireQrScan({ form, button: ui.scan, box: ui.scanResult });
  ui.skip.addEventListener('click', () => { if (!state.busy) goToName(); });
  ui.check.addEventListener('click', () => { if (!state.busy) checkConnection(); });
  ui.back.addEventListener('click', () => { hideResult(); setState({ step: 'connect' }); focusStep(); });
  ui.cancel.addEventListener('click', close);
  ui.close.addEventListener('click', close);
  ui.desktopLink.addEventListener('click', close);
  ui.dialog.addEventListener('close', () => { clearTimeout(closeTimer); run += 1; near.stop(); });
  ui.advanced.addEventListener('toggle', () => render(state.step));
  [ui.connect, ui.name, ui.done].forEach((section) => section.addEventListener('animationend', (e) => {
    if (e.target === section) section.classList.remove('add-step-in');
  }));
  form.elements.useHttps.addEventListener('change', () => syncHttpsPort(form));
  form.elements.host.addEventListener('change', () => tidyAddress(form));
  form.querySelectorAll('input[name="where"]').forEach((radio) => radio.addEventListener('change', () => {
    clearFieldErrors(form);
    run += 1; // a late answer about the other kind of recorder must not change this form
    setState({ where: radio.value, found: null, busy: false });
    hideResult();
    if (radio.value === 'remote') loadSetup();
  }));
  form.querySelectorAll('input[name="remoteBrand"]').forEach((radio) => radio.addEventListener('change', () => {
    clearFieldErrors(form);
    ui.brandHelp.classList.remove('field-error');
    setState({ brand: radio.value === 'hikvision' ? 'hikvision' : 'cpplus' });
    hideResult();
  }));
  ui.makeKey.addEventListener('click', () => {
    const field = form.elements.isupKey;
    field.value = makeIsupKey();
    clearFieldError(field);
    field.focus();
    field.select();
  });
  form.addEventListener('input', (e) => {
    if (e.target.name === 'where' || e.target.name === 'remoteBrand') return;
    clearFieldError(e.target);
    if (e.target.name === 'host' && near.unpick()) fillFound({ vendor: 'auto', httpPort: '', useHttps: false, sdkPort: '' });
    if (state.found && ui.connect.contains(e.target)) setState({ found: null });
  });

  return Object.freeze({
    /**
     * Opens the dialog: empty for a new recorder, or filled in to edit a saved one.
     * @param {object|null} [nvr]  a saved public recorder record to edit
     */
    open(nvr = null) {
      const editing = Boolean(nvr && typeof nvr.id === 'string');
      clearTimeout(closeTimer);
      run += 1;
      form.reset();
      if (editing) fillForm(form, nvr);
      const where = editing ? whereOf(nvr) : info.localRecorders ? 'local' : 'remote';
      form.elements.where.value = where;
      clearFieldErrors(form);
      hideResult();
      ui.advanced.open = false;
      state = Object.freeze({
        ...INITIAL, mode: editing ? 'edit' : 'add', where, editId: editing ? nvr.id : null, editKind: editing ? nvr.deviceKind ?? null : null,
        brand: brandOf(editing ? nvr : null, where),
        hasKey: Boolean(editing && nvr.hasIsupKey),
        saved: editing ? nvr : null,
      });
      ui.brandHelp.classList.remove('field-error');
      render();
      ui.dialog.showModal();
      if (where === 'remote') loadSetup();
      loadInfo();
      focusStep();
    },
  });
}
