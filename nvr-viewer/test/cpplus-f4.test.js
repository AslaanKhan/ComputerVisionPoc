import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ackSubChannel, addPassiveConnection, buildF4, deleteConnection, isAckSubChannelReply, isOk, keepaliveFrame, monitor,
  parseF4, regSubLink, subLinkConnectId,
} from '../src/cpplus/f4.js';
import { readFrames } from '../src/cpplus/protocol.js';

test('buildF4 writes the 32-byte f4 header and Key:Value lines ending in a blank line', () => {
  // Arrange / Act
  const frame = buildF4({ TransactionID: 7, Method: 'AddObject', ConnectProtocol: 0 });
  // Assert
  assert.equal(frame[0], 0xf4);
  assert.equal(frame.readUInt32LE(4), frame.length - 32);
  assert.ok(frame.subarray(1, 4).every((b) => b === 0) && frame.subarray(8, 32).every((b) => b === 0));
  assert.equal(frame.subarray(32).toString('latin1'), 'TransactionID:7\r\nMethod:AddObject\r\nConnectProtocol:0\r\n\r\n');
});

test('parseF4 reads CRLF and LF lines, keeps values with colons, and the first of a repeated key', () => {
  const fields = parseF4(Buffer.from('TransactionID:3\nMethod:GetParameterNamesResponse\r\nFaultCode:OK\r\nIP:0.0.0.0\nFaultCode:Error\nX:a:b\n\n'));
  assert.deepEqual({ ...fields }, {
    TransactionID: '3', Method: 'GetParameterNamesResponse', FaultCode: 'OK', IP: '0.0.0.0', X: 'a:b',
  });
  assert.ok(isOk(fields));
});

test('a built frame parses back through the shared frame reader', () => {
  const frame = buildF4(monitor({ channel: 2, stream: 1, connectionId: '42', start: true }));
  const { frames, rest } = readFrames(Buffer.concat([frame, frame.subarray(0, 10)]));
  assert.equal(frames.length, 1);
  assert.equal(rest.length, 10);
  assert.deepEqual({ ...parseF4(frames[0].payload) }, {
    Method: 'GetParameterNames', ParameterName: 'Dahua.Device.Network.Monitor.General',
    channel: '2', state: '1', ConnectionID: '42', stream: '1', specifictype: '0',
  });
});

test('buildF4 refuses values that would inject another line', () => {
  assert.throws(() => buildF4({ Method: 'A\r\nState:1' }), TypeError);
  assert.throws(() => buildF4({ 'Bad Key': 1 }), TypeError);
});

test('command builders match the recorded live-view exchange', () => {
  assert.deepEqual(addPassiveConnection(), {
    Method: 'AddObject', ParameterName: 'Dahua.Device.Network.ControlConnection.Passive', ConnectProtocol: 0,
  });
  const ack = ackSubChannel({ sessionId: -1, connectionId: '792791' });
  assert.equal(ack.SessionID, 0xffffffff, 'session id is sent unsigned');
  assert.equal(ack.TransactionID, 0);
  assert.equal(ack.Encrypt, 0);
  assert.equal(monitor({ channel: 0, stream: 0, connectionId: 1, start: false }).state, 0);
  assert.ok(isAckSubChannelReply({ Method: 'GetParameterNamesResponse', ParameterName: 'Dahua.Device.Network.ControlConnection.AckSubChannel' }));
  assert.ok(!isAckSubChannelReply({ Method: 'GetParameterNames', ParameterName: 'Dahua.Device.Network.ControlConnection.AckSubChannel' }));
});

test('keepalive is an empty a1 header', () => {
  const k = keepaliveFrame();
  assert.equal(k.length, 32);
  assert.equal(k[0], 0xa1);
  assert.equal(k.readUInt32LE(4), 0);
});

// Auto Connect (P2): the strings below are what Dahua's SDK sent (investigation/ev4/fake_e2e.out)
// and what the real recorder answered (investigation/ev5, 2026-12-21).
test('regSubLink is byte for byte the request Dahua\'s SDK sends for live view', () => {
  const frame = buildF4({ TransactionID: 25, ...regSubLink() });
  assert.equal(frame.subarray(32).toString('latin1'),
    'TransactionID:25\r\nMethod:AddObject\r\nParameterName:Dahua.Device.Network.RegSubLink.Port\r\nUse:3\r\nIP:0.0.0.0\r\nPort:0\r\nToken:\r\n\r\n');
});

test('deleteConnection is byte for byte the SDK\'s release of a sub-link', () => {
  const frame = buildF4({ TransactionID: 28, ...deleteConnection('777001') });
  assert.equal(frame.subarray(32).toString('latin1'),
    'TransactionID:28\r\nMethod:DeleteObject\r\nParameterName:Dahua.Device.Network.ControlConnection.Passive\r\nConnectionID:777001\r\n\r\n');
});

test('subLinkConnectId reads the ConnectID from the real recorder\'s reply', () => {
  const real = parseF4(Buffer.from('TransactionID:1\r\nMethod:AddObjectResponse\r\nParameterName:Dahua.Device.Network.RegSubLink.Port\r\nFaultCode:OK\r\nIP:0.0.0.0\r\nPort:0\r\nConnectID:5904037\r\nUse:3\r\n\r\n', 'latin1'));
  assert.equal(subLinkConnectId(real), '5904037');
  assert.equal(subLinkConnectId({ ...real, FaultCode: 'Error' }), null);
  assert.equal(subLinkConnectId({ ...real, ConnectID: undefined, ConnectionID: '5' }), null, 'the SDK accepts only ConnectID');
  assert.equal(subLinkConnectId({ ...real, ParameterName: 'Dahua.Device.Network.ControlConnection.Passive' }), null);
  for (const bad of ['0', '-1', 'abc', '4294967296', '12 3', '']) assert.equal(subLinkConnectId({ ...real, ConnectID: bad }), null, bad);
  assert.equal(subLinkConnectId(null), null);
});

test('ackSubChannel with encrypt is byte-for-byte the AckSubChannel the real recorder accepted in E-V6', () => {
  // Arrange: the values of the run (investigation/ev6/ev6-2026-12-21T09-35-31-421Z.log)
  const fields = ackSubChannel({ sessionId: 686971482, connectionId: '4390289', encrypt: true });
  // Act
  const frame = buildF4(fields);
  // Assert: same text, same header (payload 0xa7 = 167 bytes)
  assert.equal(frame.subarray(32).toString('latin1'), 'TransactionID:0\r\nMethod:GetParameterNames\r\n'
    + 'ParameterName:Dahua.Device.Network.ControlConnection.AckSubChannel\r\nSessionID:686971482\r\n'
    + 'ConnectionID:4390289\r\nEncrypt:1\r\n\r\n');
  assert.equal(frame.subarray(0, 32).toString('hex'), `f4000000a7${'0'.repeat(54)}`);
  assert.equal(ackSubChannel({ sessionId: 1, connectionId: 2 }).Encrypt, 0, 'plaintext unless asked');
  assert.equal(ackSubChannel({ sessionId: 1, connectionId: 2, encrypt: false }).Encrypt, 0);
});
