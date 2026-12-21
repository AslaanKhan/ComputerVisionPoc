// CP Plus sound over the private protocol: the recorder sends CPAV 0xf0 audio packets inside
// the same Monitor.General stream as the video. They are passed on to go2rtc (ffmpeg's dhav
// demuxer reads them; go2rtc turns them into AAC), only for streams whose audio is enabled.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { createAvDemuxer, TYPE_AUDIO, describeAudioCodec } from '../src/cpplus/cpav.js';
import { createLiveHub } from '../src/cpplus/live-hub.js';
import { createCpplusVideo, servesRecorder } from '../src/cpplus/live-video.js';
import { createNvrService } from '../src/nvr-service.js';
import { cpavPacket } from './helpers/cpplus-mock.js';

const quiet = { info() {}, warn() {}, error() {} };
const LAN = Object.freeze({ id: 'c0ffee01', updatedAt: 't1', vendor: 'cpplus', host: '192.0.2.10', sdkPort: 25001, username: 'u', password: 'p' });
const waitFor = async (check, ms = 2000) => {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 5));
  }
};
/** 0x83 extension: 1 channel, G.711A (0x0e), sample-rate index 2 (8000 Hz in ffmpeg's table). */
const G711A_EXT = Buffer.from([0x83, 0x01, 0x0e, 0x02]);
const video = (frameNo, keyframe) => ({ frameNo, keyframe, video: true, audio: false, dhav: Buffer.from(`V${frameNo};`) });
const audio = (frameNo) => ({ frameNo, keyframe: false, video: false, audio: true, dhav: Buffer.from(`A${frameNo};`) });

test('audio packets are marked as audio, with the codec read from their extension', () => {
  const [pkt] = createAvDemuxer().push(cpavPacket({ type: TYPE_AUDIO, ext: G711A_EXT, data: Buffer.alloc(320, 0xd5) }));
  assert.equal(pkt.audio, true);
  assert.equal(pkt.video, false);
  assert.equal(pkt.keyframe, false);
  assert.equal(pkt.audioCodec, 'g711a');
  assert.equal(pkt.data.length, 320);
  assert.equal(pkt.dhav.toString('latin1', 0, 4), 'DHAV');
});

test('the long audio extension (0x8c, 8 bytes) is read too, and unknown codecs are named by number', () => {
  const ext = Buffer.from([0x8c, 0, 0x01, 0x0a, 0x02, 0, 0, 0]);
  const [pkt] = createAvDemuxer().push(cpavPacket({ type: TYPE_AUDIO, ext, data: Buffer.alloc(8) }));
  assert.equal(pkt.audioCodec, 'g711u');
  assert.equal(describeAudioCodec(0x55), '0x55');
  const [videoPkt] = createAvDemuxer().push(cpavPacket({}));
  assert.equal(videoPkt.audio, false);
});

test('the hub passes audio to readers once they have their first keyframe', async () => {
  // Arrange
  const hub = createLiveHub({ logger: quiet });
  const up = new EventEmitter();
  up.stop = () => {};
  const got = [];
  hub.join('k', async () => up, { onPacket: (p) => got.push(p.dhav.toString()), onEnd() {} });
  await waitFor(() => hub.status()[0]?.running);
  // Act
  up.emit('packet', audio(1));
  up.emit('packet', video(2, true));
  up.emit('packet', audio(3));
  up.emit('packet', { frameNo: 4, video: false, audio: false, keyframe: false, dhav: Buffer.from('X;') });
  up.emit('packet', video(5, false));
  // Assert
  assert.deepEqual(got, ['V2;', 'A3;', 'V5;'], 'audio before the first picture and aux packets are not sent');
  hub.stop();
});

test('audio does not count as the first picture of a stream', async () => {
  const hub = createLiveHub({ logger: quiet });
  const up = new EventEmitter();
  up.stop = () => {};
  hub.join('k', async () => up, { onPacket() {}, onEnd() {} });
  await waitFor(() => hub.status()[0]?.running);
  up.emit('packet', audio(1));
  assert.equal(hub.status()[0].hasPicture, false);
  hub.stop();
});

async function setupVideo(t) {
  const opened = [];
  const openStream = async () => {
    const up = new EventEmitter();
    up.closed = false;
    up.stop = () => { if (!up.closed) { up.closed = true; up.emit('close'); } };
    opened.push(up);
    return up;
  };
  const cpVideo = createCpplusVideo({
    store: { get: (id) => (id === LAN.id ? LAN : null) }, cpplus: { acquire: async () => ({}) },
    logger: quiet, idleMs: 30, openStream, subChannelFor: () => async () => null,
  });
  assert.equal(await cpVideo.start(), true);
  t.after(() => cpVideo.stop());
  return { cpVideo, opened };
}

const httpUrl = (source) => new URL(source.slice('ffmpeg:'.length).split('#')[0]);

test('liveSource asks go2rtc for AAC sound only when the stream has sound', async (t) => {
  const { cpVideo } = await setupVideo(t);
  const plain = cpVideo.liveSource(LAN.id, '101');
  const withSound = cpVideo.liveSource(LAN.id, '101', { audio: true });
  assert.match(plain, /#input=cpplus#video=copy$/);
  assert.equal(httpUrl(plain).searchParams.has('audio'), false);
  assert.match(withSound, /#input=cpplus#video=copy#audio=aac$/);
  assert.equal(httpUrl(withSound).searchParams.get('audio'), '1');
});

async function readBody(url, opened, index, emit) {
  const body = [];
  await new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      res.on('data', (d) => { body.push(String(d)); if (body.join('').includes('V9;')) { req.destroy(); resolve(); } });
    });
    req.on('error', (err) => (err.code === 'ECONNRESET' ? resolve() : reject(err)));
    waitFor(() => opened.length > index).then(() => emit(opened[index]));
  });
  return body.join('');
}

test('a reader that asked for sound gets the audio packets; one that did not gets video only', async (t) => {
  // Arrange
  const { cpVideo, opened } = await setupVideo(t);
  const send = (up) => { up.emit('packet', video(1, true)); up.emit('packet', audio(2)); up.emit('packet', video(9, false)); };
  // Act
  const withSound = await readBody(httpUrl(cpVideo.liveSource(LAN.id, '101', { audio: true })), opened, 0, send);
  const silent = await readBody(httpUrl(cpVideo.liveSource(LAN.id, '201')), opened, 1, send);
  // Assert
  assert.equal(withSound, 'V1;A2;V9;');
  assert.equal(silent, 'V1;V9;');
});

test('nvr-service plays CP Plus private video with sound where the camera list says the stream has it', async () => {
  // Arrange
  const sources = [];
  const fakeVideo = {
    ready: true,
    servesRecorder,
    liveSource: (id, streamId, opts = {}) => { sources.push({ streamId, opts }); return `src:${streamId}:${Boolean(opts.audio)}`; },
  };
  const service = createNvrService({
    cpplus: { acquire: async () => { throw new Error('no recorder'); }, registeredSession: () => null, release() {} },
    isup: { enabled: false, playbackReady: async () => false },
    cpplusVideo: fakeVideo,
  });
  service.noteAudio(LAN, [{ main: { id: '101', audio: 'G.711A' }, sub: { id: '102', audio: '' } }]);
  // Act
  const main = await service.streamAddress(LAN, '101');
  const sub = await service.streamAddress(LAN, '102');
  // Assert
  assert.equal(main.url, 'src:101:true');
  assert.equal(main.audio, true);
  assert.equal(main.audioInSource, true);
  assert.equal(sub.url, 'src:102:false');
  assert.equal(sub.audio, false);
});
