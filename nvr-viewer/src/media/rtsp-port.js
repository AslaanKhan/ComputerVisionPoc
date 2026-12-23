// The loopback port go2rtc's RTSP server listens on. The H.264 copy and saved clips read streams back
// from it. NVR_APP_GO2RTC_RTSP_PORT moves it, so the desktop app's engine can run beside another copy.
const DEFAULT_RTSP_PORT = 8554;
const MAX_PORT = 65_535;

/** @param {string|undefined} [raw] @returns {number} */
export function readRtspPort(raw = process.env.NVR_APP_GO2RTC_RTSP_PORT) {
  const text = String(raw ?? '').trim();
  const port = /^\d{1,5}$/.test(text) ? Number(text) : 0;
  return port >= 1 && port <= MAX_PORT ? port : DEFAULT_RTSP_PORT;
}
