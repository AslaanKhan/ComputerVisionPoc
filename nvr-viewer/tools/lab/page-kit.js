// Small helpers shared by the watch, replay and findings pages (browser side).

export const RUNNER_URL = '/nvr/js/lab/runner.js';

/** An element with properties and children (text or elements); never parses HTML. */
export function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children.filter((c) => c !== null && c !== undefined && c !== false));
  return node;
}

/** Calls the lab server's JSON API ({ success, data, error }) and returns `data`, or throws with its message. */
export async function callJson(method, url, body) {
  const res = await fetch(url, {
    method, cache: 'no-store',
    ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  });
  const json = await res.json().catch(() => null);
  if (!res.ok || !json?.success) throw new Error(json?.error?.message ?? json?.error ?? `The lab server answered ${res.status}`);
  return json.data;
}

let runner = null;
/** The lab's createLabRunner, or null when runner.js is not there (yet). Loaded once. */
export function loadRunner() {
  runner ??= import(RUNNER_URL).then((m) => (typeof m.createLabRunner === 'function' ? m.createLabRunner : null), () => null);
  return runner;
}

export const megabytes = (bytes) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;
export const gigabytes = (bytes) => `${(bytes / 1024 ** 3).toFixed(1)} GB`;
/** MB below a gigabyte, GB above. */
export const diskSize = (bytes) => (bytes < 1024 ** 3 ? megabytes(bytes) : gigabytes(bytes));
export const clockTime = (ms) => new Date(ms).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' });

/** A sighting's best pictures (sharpest first in time order) as small linked images; null when it has none. */
export function pictureStrip(pictures, what) {
  if (!pictures?.length) return null;
  return el('span', { className: 'pictures' }, ...pictures.map((p) => el('a', { href: p.thumb, target: '_blank', rel: 'noopener', className: p.main ? 'main' : '' },
    el('img', { src: p.thumb, alt: `${what} at ${clockTime(p.at)}${p.angle ? `, ${p.angle}` : ''}`, loading: 'lazy',
      title: `${clockTime(p.at)}${p.sharpness ? ` · sharpness ${Math.round(p.sharpness)}` : ''}${p.heightPx ? ` · ${p.heightPx} px tall` : ''}` }))));
}
