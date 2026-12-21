// Two-way talk with a recorder's speaker (Hikvision through the remote-site service). Hold the
// button to speak: the microphone goes out as G.711 µ-law in 20 ms frames over this app's own
// WebSocket (the server adds the gateway token); what the recorder's microphone hears is played.
import { el } from '../dom.js';
import { contentDialog } from '../ui-kit.js';
import { decodeMulaw, downsampleTo8k, encodeMulaw, FRAME_BYTES, TALK_RATE } from './g711.js';

const BUFFER_FRAMES = 4096;

/** The talk socket's address on this app (same host, under the page's base). */
export function talkUrl(nvrId, channel, loc = globalThis.location, base = globalThis.document?.baseURI) {
  const url = new URL(`api/nvrs/${encodeURIComponent(nvrId)}/talk/${Number(channel)}`, base ?? loc.href);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return url.toString();
}

/** Splits encoded audio into 160-byte frames, keeping the remainder for next time. */
export function framer(send) {
  let rest = new Uint8Array(0);
  return (bytes) => {
    const all = new Uint8Array(rest.length + bytes.length);
    all.set(rest);
    all.set(bytes, rest.length);
    let at = 0;
    for (; at + FRAME_BYTES <= all.length; at += FRAME_BYTES) send(all.slice(at, at + FRAME_BYTES));
    rest = all.slice(at);
  };
}

/** One talk session: the socket, the microphone while held, and playback of what comes back. */
function createSession(nvrId, channel, say) {
  const socket = new WebSocket(talkUrl(nvrId, channel));
  socket.binaryType = 'arraybuffer';
  const audio = new AudioContext();
  let playAt = 0;
  let mic = null;
  let talking = false;
  const sendFrame = framer((frame) => { if (socket.readyState === WebSocket.OPEN) socket.send(frame); });
  socket.addEventListener('message', (e) => {
    if (typeof e.data === 'string') {
      let msg;
      try { msg = JSON.parse(e.data); } catch { return; }
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'ready') say('Connected. Hold the button to speak.');
      if (msg.type === 'error' || msg.type === 'closed') say(msg.reason || msg.message || 'Talk ended.');
      return;
    }
    const samples = decodeMulaw(new Uint8Array(e.data));
    const buffer = audio.createBuffer(1, samples.length, TALK_RATE);
    buffer.copyToChannel(samples, 0);
    const node = audio.createBufferSource();
    node.buffer = buffer;
    node.connect(audio.destination);
    playAt = Math.max(playAt, audio.currentTime + 0.05);
    node.start(playAt);
    playAt += buffer.duration;
  });
  socket.addEventListener('close', () => say('Talk ended.'));
  socket.addEventListener('error', () => say('Could not reach the recorder for talk.'));

  async function startMic() {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } });
    const source = audio.createMediaStreamSource(stream);
    const processor = audio.createScriptProcessor(BUFFER_FRAMES, 1, 1);
    processor.onaudioprocess = (e) => { if (talking) sendFrame(encodeMulaw(downsampleTo8k(e.inputBuffer.getChannelData(0), audio.sampleRate))); };
    source.connect(processor);
    processor.connect(audio.destination);
    mic = { stream, processor };
  }

  return Object.freeze({
    async press() {
      if (!mic) await startMic();
      await audio.resume();
      talking = true;
    },
    release() { talking = false; },
    close() {
      talking = false;
      if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'stop' }));
      socket.close();
      mic?.stream.getTracks().forEach((t) => t.stop());
      audio.close().catch(() => undefined);
    },
  });
}

/**
 * @param {{ id: string, name: string }} nvr @param {{ talk: (id: string) => Promise<object> }} api
 */
export function openTalk(nvr, api) {
  const status = el('p', { className: 'muted', text: 'Asking the recorder which talk channels it has…' });
  const body = el('div', { className: 'talk-body' }, [status]);
  let session = null;
  const say = (text) => { status.textContent = text; };
  (async () => {
    try {
      const info = await api.talk(nvr.id);
      if (!info.available) { say(info.reason); return; }
      const select = el('select', { attrs: { 'aria-label': 'Talk channel' } }, info.channels.map((c) => el('option', { text: `Channel ${c.id}`, attrs: { value: String(c.id) } })));
      const hold = el('button', { className: 'btn btn-primary talk-hold', text: 'Hold to talk', attrs: { type: 'button' } });
      const begin = async (e) => {
        e.preventDefault();
        session ??= createSession(nvr.id, Number(select.value), say);
        try { await session.press(); say('Speaking…'); } catch (err) { say(`The microphone could not be used: ${err.message}`); }
      };
      const end = () => { session?.release(); if (session) say('Listening. Hold the button to speak.'); };
      hold.addEventListener('pointerdown', begin);
      hold.addEventListener('pointerup', end);
      hold.addEventListener('pointerleave', end);
      select.addEventListener('change', () => { session?.close(); session = null; });
      body.replaceChildren(el('label', { className: 'field' }, [el('span', { text: 'Channel' }), select]), hold, status);
      say('Your voice goes to the speaker wired to the recorder. Hold the button to speak.');
    } catch (err) {
      say(err.message);
    }
  })();
  return contentDialog({ title: `Talk — ${nvr.name}`, body }).finally(() => session?.close());
}
