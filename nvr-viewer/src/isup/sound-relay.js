// Sound for Hikvision recorders at other sites (ISUP).
//
// The recorder sends MPEG-PS with its G.711 sound under the MPEG-audio stream id. ffmpeg reads that
// track as MP2 and fails, and the video then does not start either, unless the stream begins with
// Hikvision's "IMKH" file header: that is how ffmpeg knows the track is G.711. The ISUP gateway does
// not send the header. This relay, reachable only from inside this container (go2rtc runs here
// too), passes a gateway stream through with the header in front. Streams without sound never use it.
import http from 'node:http';
import { Readable, pipeline } from 'node:stream';

/** Hikvision's 40-byte file header; ffmpeg only looks at the "IMKH" magic. */
export const IMKH_HEADER = Buffer.concat([Buffer.from('IMKH', 'latin1'), Buffer.alloc(36)]); // written as is, never changed
export const SOUND_RELAY_PORT = 8788;
const PATH_RE = /^\/live\/([A-Za-z0-9_-]{1,64})\/(\d{3,5})$/;

/**
 * @param {{ gatewayUrl: string, token: string, host?: string, port?: number,
 *   logger?: { warn: Function }, fetchImpl?: typeof fetch }} options
 */
export function createSoundRelay({
  gatewayUrl, token, host = '127.0.0.1', port = SOUND_RELAY_PORT, logger = { warn() {} }, fetchImpl = fetch,
}) {
  const base = String(gatewayUrl).replace(/\/+$/, '');

  async function relay(req, res) {
    const match = req.method === 'GET' ? PATH_RE.exec(new URL(req.url, 'http://relay').pathname) : null;
    if (!match) { res.writeHead(404).end(); return; }
    const [, deviceId, streamId] = match;
    const stop = new AbortController();
    res.on('close', () => stop.abort()); // the player went away: stop pulling from the gateway
    let upstream;
    try {
      upstream = await fetchImpl(`${base}/live/${deviceId}/${streamId}?token=${encodeURIComponent(token)}`, { signal: stop.signal });
    } catch (err) {
      if (!stop.signal.aborted) logger.warn(`Sound relay: the gateway did not answer for ${deviceId} ${streamId} (${err.name}).`);
      if (!res.headersSent) res.writeHead(502).end();
      return;
    }
    if (!upstream.ok || !upstream.body) {
      upstream.body?.cancel().catch(() => undefined);
      res.writeHead(upstream.ok ? 502 : upstream.status).end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'video/mp2p', 'Cache-Control': 'no-store' });
    res.write(IMKH_HEADER);
    pipeline(Readable.fromWeb(upstream.body), res, () => stop.abort());
  }

  const server = http.createServer((req, res) => {
    relay(req, res).catch(() => { if (!res.headersSent) res.writeHead(500); res.end(); });
  });

  return Object.freeze({
    /** Base URL go2rtc reads from. */
    url: `http://${host}:${port}`,
    /** @returns {Promise<boolean>} false when it could not listen (sound then stays off) */
    start: () => new Promise((resolve) => {
      server.once('error', (err) => { logger.warn(`Sound relay could not start (${err.code ?? err.message}); ISUP cameras play without sound.`); resolve(false); });
      server.listen(port, host, () => resolve(true));
    }),
    stop: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); }),
    /** For tests: the port really used (port 0 picks a free one). */
    port: () => server.address()?.port ?? port,
  });
}
