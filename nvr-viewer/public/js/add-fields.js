// Form reading, browser-side checks and inline field errors for the Add-recorder dialog.
import { parseAddress } from './add-address.js';
import { FIELD_MESSAGES } from './add-copy.js';

const UNSAFE_TEXT_RE = /["\\\x00-\x1f]/;
const PORT_FIELDS = Object.freeze(['httpPort', 'rtspPort', 'sdkPort']);
const DEFAULT_HTTP_PORT = '80';
const DEFAULT_HTTPS_PORT = '443';

/** @typedef {'local'|'remote'} Where */

const text = (form, name) => String(form.elements[name]?.value ?? '');

/** @typedef {'cpplus'|'hikvision'} RemoteBrand */

const ISUP_KEY_RE = /^[\x21-\x7e]{8,32}$/;
const ISUP_DEVICE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const KEY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
/** Some recorders (DS-7632NI-K2) take 12 characters at most. */
const MADE_KEY_LENGTH = 12;

/**
 * The brand picked for a recorder at another site: CP Plus dials in over Auto Connect
 * and logs in with a user name and password; Hikvision dials in over ISUP with a key.
 * @param {HTMLFormElement} form
 * @returns {RemoteBrand}
 */
export function remoteBrand(form) {
  return text(form, 'remoteBrand') === 'hikvision' ? 'hikvision' : 'cpplus';
}

/** True when the form describes a Hikvision recorder at another site (ISUP: a key, no login). */
const isIsupForm = (form, where) => where === 'remote' && remoteBrand(form) === 'hikvision';

/**
 * A random ISUP key, without look-alike characters, for typing on the recorder.
 * @param {() => Uint8Array} [randomBytes]
 * @returns {string}
 */
export function makeIsupKey(randomBytes = () => crypto.getRandomValues(new Uint8Array(MADE_KEY_LENGTH))) {
  // 256 is not a multiple of the alphabet size; the small bias does not matter for a key this long.
  return Array.from(randomBytes(), (byte) => KEY_ALPHABET[byte % KEY_ALPHABET.length]).join('');
}

/**
 * Builds the request body the server expects from the current form.
 * A recorder "at another site" dials in: CP Plus over Auto Connect (user name and password)
 * or Hikvision over ISUP (an ISUP key instead of a login).
 * @param {HTMLFormElement} form
 * @param {Where} where
 * @returns {object}
 */
export function readInput(form, where) {
  const isRemote = where === 'remote';
  const isIsup = isIsupForm(form, where);
  const address = parseAddress(text(form, 'host'));
  // Always sent (empty means "none"), so editing a recorder that has both an address and a
  // Recorder ID keeps the ID.
  const registrationId = text(form, 'registrationId').trim();
  return {
    name: text(form, 'name').trim(),
    host: isRemote ? '' : (address.host || text(form, 'host').trim()),
    httpPort: address.port !== undefined && !isRemote ? String(address.port) : text(form, 'httpPort'),
    rtspPort: text(form, 'rtspPort'),
    sdkPort: text(form, 'sdkPort'),
    useHttps: !isRemote && form.elements.useHttps.checked,
    vendor: isRemote ? remoteBrand(form) : (text(form, 'vendor') || 'auto'),
    registrationId,
    username: isIsup ? '' : text(form, 'username').trim(),
    password: isIsup ? '' : text(form, 'password'),
    isupKey: isIsup ? text(form, 'isupKey').trim() : '',
  };
}

const isPort = (value) => value === '' || (/^\d{1,5}$/.test(value) && Number(value) >= 1 && Number(value) <= 65535);

/** Checks for the ISUP key: required when adding, optional when editing (empty keeps the saved one). */
function keyErrors(form, keyOptional) {
  const key = text(form, 'isupKey').trim();
  if (!key) return keyOptional ? {} : { isupKey: FIELD_MESSAGES.isupKeyMissing };
  return ISUP_KEY_RE.test(key) ? {} : { isupKey: FIELD_MESSAGES.isupKey };
}

/** Checks for the user name and password. */
function loginErrors(form, passwordOptional) {
  const errors = {};
  if (!text(form, 'username').trim()) errors.username = FIELD_MESSAGES.username;
  if (!passwordOptional && !text(form, 'password')) errors.password = FIELD_MESSAGES.password;
  return errors;
}

/** Checks for the connection fields. @returns {Record<string, string>} */
function connectErrors(form, where, { passwordOptional = false, keyOptional = false } = {}) {
  const errors = {};
  if (where === 'local') {
    const raw = text(form, 'host').trim();
    if (!raw) errors.host = FIELD_MESSAGES.hostMissing;
    else if (!parseAddress(raw).valid) errors.host = FIELD_MESSAGES.host;
  } else {
    const id = text(form, 'registrationId').trim();
    if (!id) errors.registrationId = FIELD_MESSAGES.registrationIdMissing;
    else if (UNSAFE_TEXT_RE.test(id)) errors.registrationId = FIELD_MESSAGES.registrationId;
    else if (isIsupForm(form, where) && !ISUP_DEVICE_ID_RE.test(id)) errors.registrationId = FIELD_MESSAGES.registrationIdIsup;
  }
  const access = isIsupForm(form, where) ? keyErrors(form, keyOptional) : loginErrors(form, passwordOptional);
  // Ports live under Advanced, after the login fields.
  const ports = where === 'local'
    ? Object.fromEntries(PORT_FIELDS.filter((name) => !isPort(text(form, name).trim())).map((name) => [name, FIELD_MESSAGES.port]))
    : {};
  return { ...errors, ...access, ...ports };
}

/**
 * Browser-side checks, in field order, so the first key is the first field to fix.
 * @param {HTMLFormElement} form
 * @param {Where} where
 * @param {{ includeName?: boolean, passwordOptional?: boolean, keyOptional?: boolean }} [opts]
 *   passwordOptional / keyOptional: editing, where an empty password or ISUP key keeps the saved one
 * @returns {Record<string, string>} field name -> plain message (empty when all good)
 */
export function validateInput(form, where, { includeName = false, passwordOptional = false, keyOptional = false } = {}) {
  const errors = connectErrors(form, where, { passwordOptional, keyOptional });
  if (includeName && UNSAFE_TEXT_RE.test(text(form, 'name'))) return { ...errors, name: FIELD_MESSAGES.name };
  return errors;
}

const errorSlot = (input) => (input?.id ? document.getElementById(`${input.id}-error`) : null);

/** Clears one field's inline error. @param {HTMLInputElement|HTMLSelectElement} input */
export function clearFieldError(input) {
  const slot = errorSlot(input);
  input.removeAttribute('aria-invalid');
  if (slot) { slot.hidden = true; slot.textContent = ''; }
}

/** Clears every inline error in the form. @param {HTMLFormElement} form */
export function clearFieldErrors(form) {
  form.querySelectorAll('[aria-invalid]').forEach(clearFieldError);
}

/**
 * Shows plain messages next to their fields.
 * @param {HTMLFormElement} form
 * @param {Record<string, string>} errors
 * @returns {HTMLElement|null} the first field with an error, to focus
 */
export function showFieldErrors(form, errors) {
  clearFieldErrors(form);
  const inputs = Object.entries(errors).map(([name, message]) => {
    const input = form.elements[name];
    const slot = errorSlot(input);
    if (!input || !slot) return null;
    input.setAttribute('aria-invalid', 'true');
    slot.textContent = message;
    slot.hidden = false;
    return input;
  }).filter(Boolean);
  return inputs[0] ?? null;
}

/**
 * Tidies a pasted address ("http://10.0.0.5:8080/login") into host + web port + HTTPS.
 * @param {HTMLFormElement} form
 * @returns {boolean} true when it changed something
 */
export function tidyAddress(form) {
  const field = form.elements.host;
  const parsed = parseAddress(field.value);
  if (!parsed.valid) return false;
  const changed = parsed.host !== field.value.trim() || parsed.port !== undefined || parsed.https !== undefined;
  if (!changed) return false;
  field.value = parsed.host;
  if (parsed.https !== undefined) form.elements.useHttps.checked = parsed.https;
  if (parsed.port !== undefined) form.elements.httpPort.value = String(parsed.port);
  else if (parsed.https) form.elements.httpPort.value = DEFAULT_HTTPS_PORT;
  return true;
}

/**
 * Keeps the web port in step with the HTTPS box (HTTPS on port 80 just hangs).
 * @param {HTMLFormElement} form
 */
export function syncHttpsPort(form) {
  const port = form.elements.httpPort;
  const https = form.elements.useHttps.checked;
  if (https && port.value === DEFAULT_HTTP_PORT) port.value = DEFAULT_HTTPS_PORT;
  if (!https && port.value === DEFAULT_HTTPS_PORT) port.value = DEFAULT_HTTP_PORT;
}

/**
 * Fills the form from a saved recorder (the password is never sent to the browser).
 * @param {HTMLFormElement} form
 * @param {object} nvr  public recorder record
 */
export function fillForm(form, nvr) {
  const set = (name, value) => { if (value !== undefined && value !== null) form.elements[name].value = String(value); };
  set('name', nvr.name);
  set('host', nvr.host);
  set('registrationId', nvr.registrationId);
  set('username', nvr.username);
  set('httpPort', nvr.httpPort);
  set('rtspPort', nvr.rtspPort);
  set('sdkPort', nvr.sdkPort);
  set('vendor', nvr.vendor);
  form.elements.useHttps.checked = Boolean(nvr.useHttps);
}

/** Ports the server uses when a port field is left empty (src/validation.js). */
const DEFAULT_PORTS = Object.freeze({ httpPort: '80', rtspPort: '554', sdkPort: '25001' });

/**
 * Where the server sends the login: the address and ports, or the Recorder ID of a recorder at
 * another site. Mirrors connectionTarget in src/recorder-address.js.
 * @param {object|null|undefined} nvr  a saved recorder or the form's input
 * @returns {string}
 */
export function connectionTargetOf(nvr) {
  const host = String(nvr?.host ?? '').trim().toLowerCase();
  if (!host) return `id:${String(nvr?.registrationId ?? '').trim()}`;
  const port = (name) => String(nvr?.[name] ?? '').trim() || DEFAULT_PORTS[name];
  return ['host', host, port('httpPort'), port('rtspPort'), port('sdkPort')].join('|');
}

/**
 * True when an edit leaves the password empty but sends the recorder somewhere else: the server
 * only keeps a saved password for the address it was saved for.
 * @param {object|null} saved  the saved public recorder
 * @param {{ password?: string, isupKey?: string }} input  from readInput
 */
export function needsPasswordAgain(saved, input) {
  if (!saved || input?.password) return false;
  if (!input?.username) return false; // a Hikvision recorder at another site has a key, not a password
  return connectionTargetOf(saved) !== connectionTargetOf(input);
}

/**
 * Where a saved recorder lives: "remote" when it only has a Recorder ID.
 * @param {object|null} nvr
 * @returns {Where}
 */
export function whereOf(nvr) {
  return nvr?.registrationId && !nvr?.host ? 'remote' : 'local';
}
