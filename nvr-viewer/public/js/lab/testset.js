// Saving camera frames for the lab's test set. Only works with the local lab server
// (tools/lab/dev-server.js), which keeps them in a folder on this computer; on a real server the
// button does not appear. Frames are full size, as the camera sent them.
const DATA = '/lab-data/';
const JPEG_QUALITY = 0.92;

/** True when this page is served by the local lab server. */
export async function testSetAvailable() {
  try {
    const res = await fetch(DATA, { cache: 'no-store' });
    return res.ok && Array.isArray(await res.json());
  } catch {
    return false;
  }
}

const two = (n) => String(n).padStart(2, '0');

/** "office-entry-20261221-013000-123": the camera's name and the moment, safe as a file name. */
export function frameName(camera, date) {
  const slug = String(camera || 'camera').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'camera';
  const stamp = `${date.getFullYear()}${two(date.getMonth() + 1)}${two(date.getDate())}-${two(date.getHours())}${two(date.getMinutes())}${two(date.getSeconds())}`;
  return `${slug}-${stamp}-${String(date.getMilliseconds()).padStart(3, '0')}`;
}

async function put(name, body, type) {
  const res = await fetch(`${DATA}${name}`, { method: 'PUT', headers: { 'Content-Type': type }, body });
  if (!res.ok) throw new Error(`Could not save ${name} (HTTP ${res.status})`);
}

/**
 * Saves the video's current frame and a note of where it came from.
 * @returns {Promise<string>} the frame's name
 */
export async function saveFrame(video, camera) {
  const canvas = document.createElement('canvas');
  canvas.width = video.videoWidth;
  canvas.height = video.videoHeight;
  canvas.getContext('2d').drawImage(video, 0, 0);
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', JPEG_QUALITY));
  if (!blob) throw new Error('Could not take the picture');
  const name = frameName(camera, new Date());
  await put(`${name}.jpg`, blob, 'image/jpeg');
  const note = { camera, width: canvas.width, height: canvas.height, savedAt: new Date().toISOString(), marks: null, checked: [] };
  await put(`${name}.json`, JSON.stringify(note), 'application/json');
  return name;
}
