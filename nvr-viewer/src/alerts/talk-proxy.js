// Two-way talk: the browser's WebSocket to /api/nvrs/<id>/talk/<channel> is relayed byte for
// byte to the ISUP gateway's talk socket (ws://<gateway>:8082/talk/<deviceId>/<channel>?codec=g711u)
// with the gateway token added here, so the token never reaches the browser. The browser's own
// handshake key is passed on, so the gateway's answer completes the browser's handshake.
import net from 'node:net';
import tls from 'node:tls';

export const TALK_PATH_RE = /^\/api\/nvrs\/([a-f0-9]{8})\/talk\/(\d{1,3})$/;
const KEY_RE = /^[A-Za-z0-9+/]{22}==$/;
const CONNECT_TIMEOUT_MS = 10_000;

const refuse = (socket, status) => {
  socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
};

/**
 * @param {{ wsUrl: string, token: string, findRecorder: (id: string) => object|null,
 *   canTalk: (nvr: object) => boolean, logger?: object }} deps
 */
export function createTalkProxy({ wsUrl, token, findRecorder, canTalk, logger = null }) {
  const target = new URL(wsUrl);
  const secure = target.protocol === 'wss:';
  const port = Number(target.port) || (secure ? 443 : 80);

  /**
   * Handles the upgrade when the path is a talk path; returns false otherwise.
   * @param {import('node:http').IncomingMessage} req @param {import('node:net').Socket} socket
   * @param {Buffer} head @param {URL} url
   */
  function handleUpgrade(req, socket, head, url) {
    const match = TALK_PATH_RE.exec(url.pathname);
    if (!match) return false;
    const nvr = findRecorder(match[1]);
    const channel = Number(match[2]);
    const key = String(req.headers['sec-websocket-key'] ?? '');
    if (!nvr || !canTalk(nvr)) { refuse(socket, '404 Not Found'); return true; }
    if (!KEY_RE.test(key) || req.headers['sec-websocket-version'] !== '13' || channel < 1) { refuse(socket, '400 Bad Request'); return true; }
    const pathOut = `${target.pathname.replace(/\/+$/, '')}/talk/${encodeURIComponent(nvr.registrationId)}/${channel}?codec=g711u`;
    const request = [
      `GET ${pathOut} HTTP/1.1`, `Host: ${target.host}`, 'Upgrade: websocket', 'Connection: Upgrade',
      `Sec-WebSocket-Key: ${key}`, 'Sec-WebSocket-Version: 13', `Authorization: Bearer ${token}`, '', '',
    ].join('\r\n');
    let linked = false;
    const onConnect = () => {
      linked = true;
      upstream.setTimeout(0);
      upstream.write(request);
      if (head?.length) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
      logger?.info?.(`Talk: ${nvr.id} camera ${channel} opened.`);
    };
    const upstream = secure
      ? tls.connect({ host: target.hostname, port, servername: target.hostname }, onConnect)
      : net.connect(port, target.hostname, onConnect);
    upstream.setTimeout(CONNECT_TIMEOUT_MS, () => upstream.destroy(new Error('timeout')));
    upstream.on('error', (err) => {
      logger?.warn?.(`Talk: the gateway could not be reached (${err.message}).`);
      if (!linked && !socket.destroyed) refuse(socket, '502 Bad Gateway');
      else socket.destroy();
    });
    upstream.on('close', () => { if (linked) socket.destroy(); });
    socket.on('error', () => upstream.destroy());
    socket.on('close', () => upstream.destroy());
    return true;
  }

  return Object.freeze({ handleUpgrade });
}
