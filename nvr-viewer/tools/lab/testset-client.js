// Reading and writing the test set through the local lab server (dev-server.js → /lab-data/).
const DATA = '/lab-data/';

async function ok(res, what) {
  if (!res.ok) throw new Error(`${what} failed (HTTP ${res.status})`);
  return res;
}

/** The saved frames, newest first: [{ name, note }] where name has no extension. */
export async function listFrames() {
  const files = await (await ok(await fetch(DATA, { cache: 'no-store' }), 'Listing the test set')).json();
  const names = files.filter((f) => f.name.endsWith('.json')).map((f) => f.name.slice(0, -5)).sort().reverse();
  return Promise.all(names.map(async (name) => ({ name, note: await readNote(name) })));
}

export async function readNote(name) {
  return (await ok(await fetch(`${DATA}${name}.json`, { cache: 'no-store' }), `Reading ${name}`)).json();
}

export async function writeNote(name, note) {
  await ok(await fetch(`${DATA}${name}.json`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(note),
  }), `Saving ${name}`);
}

/** The frame's picture, decoded. */
export async function loadPicture(name) {
  const blob = await (await ok(await fetch(`${DATA}${name}.jpg`, { cache: 'no-store' }), `Loading ${name}`)).blob();
  return createImageBitmap(blob);
}

/** The detector's kind names, for the kind list. */
export async function kindList() {
  const config = await (await ok(await fetch('/nvr/vendor/dfine/dfine_s_obj365.config.json'), 'Loading kind names')).json();
  const { kindNames } = await import('/nvr/js/lab/dfine.js');
  return kindNames(config).filter((k) => k && k !== 'none');
}
