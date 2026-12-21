/**
 * Reads the text of a recorder's QR code (from its label, its screen or a phone app) into the
 * parts the Add-recorder form needs. Pure: nothing here touches the page, so it is tested on its own.
 *
 * QR text is untrusted: it is cut to QR_TEXT_MAX characters, only printable ASCII is kept, and every
 * part handed back matches a strict pattern. The page shows it with textContent only.
 *
 * Formats (none checked on our own recorders yet; `confidence` says how sure each one is):
 *  - dahua-fields  "{SN:…,DT:…,SC:…,NC:…}" — documented for Imou (a Dahua brand) by
 *                  https://cctvapp.net/2024/05/21/cau-truc-ma-qr-code-tren-camera-imou/ ; CP Plus
 *                  labels are expected to match but are not seen yet. Variants without braces,
 *                  with ";" or line breaks are inferred.
 *  - dahua-serial  a bare 15-character serial (Dahua / CP Plus P2P page) — inferred.
 *  - hik-label     serial (1 letter + 8 digits, or 9 digits), 6-letter verification code and model,
 *                  one per line, maybe after a web address — inferred: Hikvision documents that the
 *                  label QR holds those three, not their layout.
 *  - hik-serial-full  the long serial "DS-…<yyyymmdd><4 letters><short serial>[letters]" — inferred.
 *  - app-link      a web link; only a serial parameter is read from it, it is never opened — inferred.
 *  - unknown       none of these: the parts that could be a serial are offered to pick from.
 * @typedef {'dahua-fields'|'dahua-serial'|'hik-label'|'hik-serial-full'|'app-link'|'unknown'} QrFormat
 * @typedef {{ format: QrFormat, brand: 'hikvision'|'cpplus'|null, serial: string, model: string, code: string,
 *   confidence: 'documented'|'inferred'|'none', candidates: string[], text: string, cut: boolean, note: string }} QrResult
 */

export const QR_TEXT_MAX = 512;
const MAX_CANDIDATES = 8;

const SERIAL_RE = /^[A-Za-z0-9_-]{4,64}$/;
const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9_\-/().]{0,47}$/;
const DAHUA_CODE_RE = /^[A-Za-z0-9]{4,32}$/;
const HIK_SERIAL_RE = /^(?:[A-Z]\d{8}|\d{9})$/;
const HIK_CODE_RE = /^[A-Z]{6}$/;
const HIK_MODEL_RE = /^(?:i?DS|IDS|CS|HWN|HWI|HWP|HWD|AE)-[A-Z0-9][A-Z0-9-]{1,40}$/i;
const HIK_FULL_RE = /^(?<model>(?:i?DS|IDS|CS)-[A-Z0-9-]+?)20\d{6}[A-Z]{4}(?<sn>[A-Z]\d{8}|\d{9})[A-Z]{0,4}$/;
const DAHUA_SERIAL_RE = /^(?=[A-Z0-9]*\d)(?=[A-Z0-9]*[A-Z])[A-Z0-9]{15}$/;
const HEADER_RE = /^(?:https?:\/\/)?(?:www\.)?(?:ys7|ezviz[a-z0-9]*|hik-connect|hikvision|hik-proconnect)\.(?:com|net|cn)\/?$/i;
const FIELD_RE = /^\s*([A-Za-z]{2,5})\s*:\s*(.*?)\s*$/;
const URL_SERIAL_KEYS = Object.freeze(['sn', 'serial', 'serialno', 'deviceserial', 'devsn', 'subserial']);
const URL_MODEL_KEYS = Object.freeze(['model', 'dt', 'devicetype']);
const HIK_HOST_RE = /(?:^|\.)(?:hik-connect|hikvision|hik-proconnect|ezviz[a-z0-9]*|ys7)\.[a-z]+$/i;
const DAHUA_HOST_RE = /(?:^|\.)(?:dahua[a-z0-9]*|imou[a-z0-9]*|cpplus[a-z0-9]*|gotop2p|easy4ip)\.[a-z]+$/i;

const LINK_NOTE = "This QR code holds a web link (for example a share code from a phone app), not the recorder's details. Type the serial number instead.";

/**
 * Keeps printable ASCII, tabs and line breaks; cuts to QR_TEXT_MAX characters.
 * @param {unknown} raw @returns {{ text: string, cut: boolean }}
 */
export function cleanQrText(raw) {
  const kept = String(raw ?? '').replace(/[^\x20-\x7e\r\n\t]/g, '');
  return { text: kept.slice(0, QR_TEXT_MAX), cut: kept.length > QR_TEXT_MAX };
}

const keep = (value, re) => (re.test(value) ? value : '');

/** @returns {QrResult} */
function result(base, extra) {
  return Object.freeze({
    format: 'unknown', brand: null, serial: '', model: '', code: '', confidence: 'none', candidates: [], note: '', ...base, ...extra,
  });
}

/** "{SN:…,DT:…,SC:…}" with or without braces; separators "," ";" or line breaks. */
function readFields(text) {
  const body = text.trim().replace(/^\{/, '').replace(/\}$/, '');
  const parts = body.split(/[,;\r\n]+/).filter((p) => p.trim());
  const pairs = parts.map((p) => FIELD_RE.exec(p));
  if (!parts.length || pairs.some((m) => !m)) return null;
  const fields = Object.fromEntries(pairs.map(([, key, value]) => [key.toUpperCase(), value]));
  const serial = keep(fields.SN ?? '', SERIAL_RE);
  if (!serial) return null;
  return {
    format: 'dahua-fields', brand: 'cpplus', serial, model: keep(fields.DT ?? '', MODEL_RE),
    code: keep(fields.SC ?? '', DAHUA_CODE_RE), confidence: /^\{.*\}$/s.test(text.trim()) ? 'documented' : 'inferred',
  };
}

/** A single web link: a serial parameter is read, nothing else. */
function readLink(text) {
  let url;
  try { url = new URL(text.trim()); } catch { return null; }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  const params = new Map([...url.searchParams].map(([k, v]) => [k.toLowerCase(), v]));
  const pick = (keys, re) => keys.map((k) => keep(params.get(k) ?? '', re)).find(Boolean) ?? '';
  const brand = HIK_HOST_RE.test(url.hostname) ? 'hikvision' : DAHUA_HOST_RE.test(url.hostname) ? 'cpplus' : null;
  const serial = pick(URL_SERIAL_KEYS, SERIAL_RE);
  return {
    format: 'app-link', brand, serial, model: pick(URL_MODEL_KEYS, MODEL_RE), confidence: 'inferred',
    note: serial ? '' : LINK_NOTE,
  };
}

/** Hikvision label parts, in any order, separated by line breaks or spaces. */
function readHikvision(tokens) {
  const full = tokens.map((t) => HIK_FULL_RE.exec(t)).find(Boolean);
  if (full) {
    return { format: 'hik-serial-full', brand: 'hikvision', serial: full.groups.sn, model: full.groups.model, confidence: 'inferred' };
  }
  const serial = tokens.find((t) => HIK_SERIAL_RE.test(t));
  if (!serial) return null;
  return {
    format: 'hik-label', brand: 'hikvision', serial, confidence: 'inferred',
    code: tokens.find((t) => HIK_CODE_RE.test(t)) ?? '', model: tokens.find((t) => HIK_MODEL_RE.test(t)) ?? '',
  };
}

/** The parts that could be a serial, for the person to pick from. */
function candidatesOf(text) {
  const parts = text.split(/[^A-Za-z0-9_-]+/).filter((p) => SERIAL_RE.test(p));
  return [...new Set(parts)].slice(0, MAX_CANDIDATES);
}

/**
 * Reads a recorder QR code's text.
 * @param {unknown} raw  the decoded text, as the scanner gave it
 * @returns {QrResult}
 */
export function parseRecorderQr(raw) {
  const { text, cut } = cleanQrText(raw);
  const base = { text, cut };
  const tokens = text.split(/\s+/).filter(Boolean);
  if (!tokens.length) return result(base, {});
  const found = readFields(text)
    ?? (tokens.length === 1 && /^https?:/i.test(tokens[0]) ? readLink(tokens[0]) : null)
    ?? readHikvision(tokens.filter((t) => !HEADER_RE.test(t)))
    ?? (tokens.length === 1 && DAHUA_SERIAL_RE.test(tokens[0])
      ? { format: 'dahua-serial', brand: 'cpplus', serial: tokens[0], confidence: 'inferred' } : null);
  if (found) return result(base, found);
  return result(base, { candidates: candidatesOf(text) });
}

const BRAND_NAMES = Object.freeze({ hikvision: 'Hikvision', cpplus: 'CP Plus' });
/** The Add-recorder name field takes up to 60 characters. */
const NAME_MAX = 60;

/**
 * A name for the list, from what the code said ('' when it said nothing usable).
 * @param {{ brand: string|null, model: string, serial: string }} parsed @returns {string}
 */
export function suggestedQrName({ brand, model, serial }) {
  const label = BRAND_NAMES[brand] ?? '';
  if (model) return [label, model].filter(Boolean).join(' ').slice(0, NAME_MAX);
  if (!serial) return '';
  return `${label || 'Recorder'} ${serial}`.slice(0, NAME_MAX);
}
