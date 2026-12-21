// Starts a fake recorder (or single IP camera) for trying the UI without real hardware.
// Usage: node scripts/mock-nvr.js [hikvision|dahua|hikvision-camera|dahua-camera] [folder with cam1.jpg, cam2.jpg, ...]
// Login: admin / S3cret!pass
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { startMockNvr, DEFAULT_ROUTES } from '../test/helpers/mock-nvr.js';
import { JPEG_BYTES, TIME_XML } from '../test/helpers/fixtures.js';
import * as D from '../test/helpers/dahua-fixtures.js';
import * as C from '../test/helpers/camera-fixtures.js';
import { logger } from '../src/logger.js';

const [brand = 'hikvision', framesDir] = process.argv.slice(2);
const CAMERAS = [1, 2, 3];

const frame = async (no) => {
  if (!framesDir) return JPEG_BYTES;
  try {
    return await readFile(path.join(framesDir, `cam${no}.jpg`));
  } catch {
    return JPEG_BYTES;
  }
};
const jpeg = async (no) => ({ type: 'image/jpeg', body: await frame(no) });
const textRoute = (body) => ({ type: 'text/plain', body });

async function hikvisionRoutes() {
  const pictures = await Promise.all(CAMERAS.flatMap((no) => [1, 2].map(async (s) =>
    [`/ISAPI/Streaming/channels/${no * 100 + s}/picture`, await jpeg(no)])));
  return { ...DEFAULT_ROUTES, ...Object.fromEntries(pictures) };
}

async function dahuaRoutes() {
  const cfg = (name) => `/cgi-bin/configManager.cgi?action=getConfig&name=${name}`;
  const pictures = await Promise.all(CAMERAS.map(async (no) => [`/cgi-bin/snapshot.cgi?channel=${no}`, await jpeg(no)]));
  return {
    '/cgi-bin/magicBox.cgi?action=getSystemInfo': textRoute(D.SYSTEM_INFO),
    '/cgi-bin/magicBox.cgi?action=getSoftwareVersion': textRoute(D.SOFTWARE_VERSION),
    [cfg('ChannelTitle')]: textRoute(D.CHANNEL_TITLES),
    [cfg('Encode')]: textRoute(D.ENCODE),
    [cfg('RemoteDevice')]: textRoute(D.REMOTE_DEVICES),
    [cfg('Network')]: textRoute(D.NETWORK),
    [cfg('NTP')]: textRoute(D.NTP),
    '/cgi-bin/api/LogicDeviceManager/getCameraState': { type: 'application/json', body: D.CAMERA_STATES },
    '/cgi-bin/storageDevice.cgi?action=getDeviceAllInfo': textRoute(D.STORAGE),
    '/cgi-bin/global.cgi?action=getCurrentTime': textRoute(D.CURRENT_TIME),
    ...Object.fromEntries(pictures),
  };
}

/** A single Hikvision IP camera: its own deviceInfo and streams, no recorder (InputProxy) endpoints. */
async function hikvisionCameraRoutes() {
  const picture = await jpeg(1);
  return {
    '/ISAPI/System/deviceInfo': { type: 'application/xml', body: C.HIK_CAMERA_INFO_XML },
    '/ISAPI/Streaming/channels': { type: 'application/xml', body: C.HIK_CAMERA_STREAMS_XML },
    '/ISAPI/Streaming/channels/101/picture': picture,
    '/ISAPI/Streaming/channels/102/picture': picture,
    '/ISAPI/System/time': { type: 'application/xml', body: TIME_XML },
  };
}

/** A single Dahua IP camera: no RemoteDevice list or LogicDeviceManager camera states. */
async function dahuaCameraRoutes() {
  const cfg = (name) => `/cgi-bin/configManager.cgi?action=getConfig&name=${name}`;
  return {
    '/cgi-bin/magicBox.cgi?action=getSystemInfo': textRoute(C.DAHUA_CAMERA_SYSTEM_INFO),
    '/cgi-bin/magicBox.cgi?action=getSoftwareVersion': textRoute(C.DAHUA_CAMERA_VERSION),
    '/cgi-bin/magicBox.cgi?action=getDeviceType': textRoute(C.DAHUA_CAMERA_DEVICE_TYPE),
    '/cgi-bin/magicBox.cgi?action=getMachineName': textRoute(C.DAHUA_CAMERA_MACHINE_NAME),
    '/cgi-bin/devVideoInput.cgi?action=getCollect': textRoute(C.DAHUA_CAMERA_VIDEO_INPUTS),
    [cfg('ChannelTitle')]: textRoute(C.DAHUA_CAMERA_TITLES),
    [cfg('Encode')]: textRoute(C.DAHUA_CAMERA_ENCODE),
    [cfg('Network')]: textRoute(C.DAHUA_CAMERA_NETWORK),
    [cfg('NTP')]: textRoute(D.NTP),
    '/cgi-bin/global.cgi?action=getCurrentTime': textRoute(C.DAHUA_CAMERA_TIME),
    '/cgi-bin/snapshot.cgi?channel=1': await jpeg(1),
  };
}

const BUILDERS = Object.freeze({
  dahua: dahuaRoutes, 'hikvision-camera': hikvisionCameraRoutes, 'dahua-camera': dahuaCameraRoutes,
});
const routes = await (BUILDERS[brand] ?? hikvisionRoutes)();
const nvr = await startMockNvr({ routes });
const kind = brand.endsWith('-camera') ? 'camera' : 'recorder';
logger.info(`Mock ${brand} ${kind} on http://127.0.0.1:${nvr.port}  user: admin  password: S3cret!pass`);
