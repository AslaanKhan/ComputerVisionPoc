import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCpplusManager } from '../src/cpplus/manager.js';
import { startMockRecorder } from './helpers/cpplus-mock.js';

const quiet = { info() {}, warn() {}, error() {} };

test('callers asking for a session at the same moment share one login', async (t) => {
  // Arrange: a fake recorder on a random loopback port
  const mock = await startMockRecorder();
  const manager = createCpplusManager({ timeoutMs: 3000, logger: quiet });
  t.after(async () => { manager.stop(); await mock.close(); });
  const nvr = { id: 'c0ffee01', updatedAt: 't1', host: '127.0.0.1', sdkPort: mock.port, username: 'u', password: 'p' };
  // Act
  const sessions = await Promise.all([1, 2, 3, 4].map(() => manager.acquire(nvr)));
  // Assert
  assert.equal(mock.logins(), 1);
  assert.ok(sessions.every((s) => s === sessions[0]));
  assert.equal(manager.status().directSessions, 1);
  assert.equal(await manager.acquire(nvr), sessions[0], 'later callers reuse it too');
});
