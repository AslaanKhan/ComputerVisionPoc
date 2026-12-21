import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCameras, isValidStreamId, parseDeviceInfo, parseInputProxyChannels,
  parseInputProxyStatus, parseStreamingChannels,
} from '../src/isapi/parsers.js';
import { DEVICE_INFO_XML, INPUTS_XML, SINGLE_STREAM_XML, STATUS_XML, STREAMS_XML } from './helpers/fixtures.js';

test('parseDeviceInfo reads model, serial and firmware from namespaced XML', () => {
  const info = parseDeviceInfo(Buffer.from(DEVICE_INFO_XML));
  assert.equal(info.model, 'PT-NR3A32-M8');
  assert.equal(info.firmwareVersion, 'V4.63.010');
  assert.equal(info.deviceType, 'NVR');
});

test('parseDeviceInfo rejects other documents', () => {
  assert.throws(() => parseDeviceInfo('<ResponseStatus><statusCode>4</statusCode></ResponseStatus>'));
});

test('parseStreamingChannels maps ids to camera/stream and converts frame rate', () => {
  const streams = parseStreamingChannels(STREAMS_XML);
  assert.equal(streams.length, 5);
  assert.deepEqual({ ...streams[0] }, {
    id: '101', cameraNo: 1, streamType: 1, name: 'Gate', codec: 'H.265', width: 2560, height: 1440, fps: 20,
    bitrateKbps: 4096, bitrateMode: 'VBR', audio: '',
  });
  assert.equal(streams[1].bitrateKbps, 512, 'CBR uses the constant rate');
  assert.equal(streams[1].bitrateMode, 'CBR');
  assert.equal(streams[2].bitrateKbps, null, 'missing bitrate stays empty');
});

test('parseStreamingChannels handles a single channel and empty documents', () => {
  assert.equal(parseStreamingChannels(SINGLE_STREAM_XML).length, 1);
  assert.deepEqual(parseStreamingChannels('<StreamingChannelList/>'), []);
});

test('parseInputProxyChannels and parseInputProxyStatus read NVR camera inputs', () => {
  const inputs = parseInputProxyChannels(INPUTS_XML);
  assert.deepEqual(inputs.map((i) => i.cameraNo), [1, 2, 3]);
  assert.equal(inputs[0].ipAddress, '192.168.254.2');
  assert.equal(inputs[0].protocol, 'HIKVISION');
  assert.equal(inputs[0].port, 8000);
  assert.equal(inputs[1].protocol, '');
  assert.equal(inputs[1].port, null);
  assert.ok(!JSON.stringify(inputs).includes('admin'), 'camera login names are not passed on');
  const status = parseInputProxyStatus(STATUS_XML);
  assert.equal(status.get(1), true);
  assert.equal(status.get(3), false);
});

test('buildCameras merges inputs, status and streams, with fallbacks', () => {
  const cameras = buildCameras({
    inputs: parseInputProxyChannels(INPUTS_XML),
    statuses: parseInputProxyStatus(STATUS_XML),
    streams: parseStreamingChannels(STREAMS_XML),
  });
  assert.equal(cameras.length, 3);
  assert.equal(cameras[0].name, 'Gate');
  assert.equal(cameras[0].sub.codec, 'H.264');
  assert.equal(cameras[2].name, 'Camera 03', 'empty input name falls back to stream name');
  assert.equal(cameras[2].online, false);
  assert.equal(cameras[2].sub.id, '302', 'missing sub stream falls back to the standard id');
});

test('buildCameras works from streams alone (DVR / camera without inputs)', () => {
  const cameras = buildCameras({ streams: parseStreamingChannels(STREAMS_XML) });
  assert.deepEqual(cameras.map((c) => c.cameraNo), [1, 2, 3]);
  assert.equal(cameras[0].online, null);
});

test('isValidStreamId accepts 3-5 digit ids only', () => {
  assert.ok(isValidStreamId('101'));
  assert.ok(isValidStreamId('3302'));
  assert.ok(!isValidStreamId('1'));
  assert.ok(!isValidStreamId('101/../x'));
});

test('parseStreamingChannels reads whether a stream carries sound', () => {
  const xml = `<StreamingChannelList><StreamingChannel><id>2501</id><Video><videoCodecType>H.265</videoCodecType></Video>
    <Audio><enabled>true</enabled><audioCompressionType>G.711alaw</audioCompressionType></Audio></StreamingChannel>
    <StreamingChannel><id>2502</id><Audio><enabled>false</enabled><audioCompressionType>G.711alaw</audioCompressionType></Audio></StreamingChannel>
    </StreamingChannelList>`;
  const [main, sub] = parseStreamingChannels(xml);
  assert.equal(main.audio, 'G.711alaw');
  assert.equal(sub.audio, '');
});
