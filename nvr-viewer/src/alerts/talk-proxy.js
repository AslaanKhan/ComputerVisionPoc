// Two-way talk: the browser's WebSocket to /api/nvrs/<id>/talk/<channel> is relayed byte for
// byte to the ISUP gateway's talk socket (ws://<gateway>:8082/talk/<deviceId>/<channel>?codec=g711u)
// with the gateway token added here, so the token never reaches the browser. The browser's own
// handshake key is passed on, so the gateway's answer completes the browser's handshake.
import net from 'node:net';
import tls from 'node:tls';

export const TALK_PATH_RE = /^\/api\/nvrs\/([a-f0-9]{8})\/talk\/(\d{1,3})$/;
const KEY_RE = /^[A-Za-z0-9+/]{22}==$/;
/** Until the gateway's "101 Switching Protocols" arrives; a talk link is idle-free after that. */
const HANDSHAKE_TIMEOUT_MS = 10_000;
export const MAX_TALKS_PER_RECORDER = 1;
export const MAX_TALKS = 4;
const SWITCHED_RE = /^HTTP\/1\.[01] 101 /;

const refuse = (socket, status) => {
  socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
};

/**
 * @param {{ wsUrl: string, token: string, findRecorder: (id: string) => object|null|Promise<object|null>,
 *   canTalk: (nvr: object) => boolean, logger?: object }} deps
 */
export function createTalkProxy({ wsUrl, token, findRecorder, canTalk, logger = null, handshakeMs = HANDSHAKE_TIMEOUT_MS }) {
  const target = new URL(wsUrl);
  /** Open talk links per recorder id. */
  const open = new Map();
  const total = () => [...open.values()].reduce((a, b) => a + b, 0);
  const take = (id) => open.set(id, (open.get(id) ?? 0) + 1);
  const release = (id) => {
    const left = (open.get(id) ?? 1) - 1;
    if (left > 0) open.set(id, left); else open.delete(id);
  };
  const secure = target.protocol === 'wss:';
  const port = Number(target.port) || (secure ? 443 : 80);

  /**
   * Handles the upgrade when the path is a talk path; returns false otherwise. The recorder is looked
   * up first (a repository may answer with a promise); a lookup that fails is refused, never left open.
   * @param {import('node:http').IncomingMessage} req @param {import('node:net').Socket} socket
   * @param {Buffer} head @param {URL} url
   */
  function handleUpgrade(req, socket, head, url) {
    const match = TALK_PATH_RE.exec(url.pathname);
    if (!match) return false;
    Promise.resolve(findRecorder(match[1])).then((nvr) => link(req, socket, head, match, nvr)).catch((err) => {
      logger?.warn?.(`Talk: the recorder could not be read (${err.message}).`);
      if (!socket.destroyed) refuse(socket, '500 Internal Server Error');
    });
    return true;
  }

  /** Links an accepted talk upgrade to the gateway, or refuses it. */
  function link(req, socket, head, match, nvr) {
    const channel = Number(match[2]);
    const key = String(req.headers['sec-websocket-key'] ?? '');
    if (!nvr || !canTalk(nvr)) { refuse(socket, '404 Not Found'); return; }
    if (!KEY_RE.test(key) || req.headers['sec-websocket-version'] !== '13' || channel < 1) { refuse(socket, '400 Bad Request'); return; }
    if ((open.get(nvr.id) ?? 0) >= MAX_TALKS_PER_RECORDER || total() >= MAX_TALKS) { refuse(socket, '429 Too Many Requests'); return; }
    take(nvr.id);
    let released = false;
    const done = () => { if (!released) { released = true; release(nvr.id); } };
    const pathOut = `${target.pathname.replace(/\/+$/, '')}/talk/${encodeURIComponent(nvr.registrationId)}/${channel}?codec=g711u`;
    const request = [
      `GET ${pathOut} HTTP/1.1`, `Host: ${target.host}`, 'Upgrade: websocket', 'Connection: Upgrade',
      `Sec-WebSocket-Key: ${key}`, 'Sec-WebSocket-Version: 13', `Authorization: Bearer ${token}`, '', '',
    ].join('\r\n');
    let linked = false;
    const onConnect = () => {
      linked = true;
      // The timeout stays until the gateway switches protocols; a refusal passes through as is.
      upstream.once('data', (chunk) => { if (SWITCHED_RE.test(String(chunk.subarray(0, 32)))) upstream.setTimeout(0); });
      upstream.write(request);
      if (head?.length) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
      logger?.info?.(`Talk: ${nvr.id} camera ${channel} opened.`);
    };
    const upstream = secure
      ? tls.connect({ host: target.hostname, port, servername: target.hostname }, onConnect)
      : net.connect(port, target.hostname, onConnect);
    upstream.setTimeout(handshakeMs, () => upstream.destroy(new Error('timeout')));
    upstream.on('error', (err) => {
      logger?.warn?.(`Talk: the gateway could not be reached (${err.message}).`);
      if (!linked && !socket.destroyed) refuse(socket, '502 Bad Gateway');
      else socket.destroy();
    });
    upstream.on('close', () => { done(); if (linked) socket.destroy(); });
    socket.on('error', () => upstream.destroy());
    socket.on('close', () => upstream.destroy());
  }

  return Object.freeze({ handleUpgrade, openCount: total });
}
