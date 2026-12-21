import { test } from 'node:test';
import assert from 'node:assert/strict';
import { plainSentence, stripTechnical, recentProblems, summarize, whenText, MAX_PROBLEMS } from '../public/js/diag-plain.js';

test('translates known technical messages', () => {
  assert.equal(plainSentence('keepAlive failed: request timed out'), 'A recorder stopped answering for a while.');
  assert.equal(plainSentence('Auto Connect from 1.2.3.4:5000: unknown device "ABC" (add a recorder with this Registration ID).'), 'A recorder at another site tried to connect, but it has not been added to this app yet.');
  assert.equal(plainSentence('Auto Connect: "X" from 1.2.3.4 registered and logged in.'), 'The recorder at another site connected.');
  assert.equal(plainSentence('go2rtc is not installed, so live video is off (snapshots still work). Run "npm run setup".'), 'Live video is not available, so cameras show pictures instead.');
  assert.equal(plainSentence('GET /api/nvrs failed: Error: boom\n    at x (y.js:1:1)'), 'Something went wrong inside the app. If it keeps happening, ask your installer.');
});

test('strips stack, codes, urls and addresses from unknown messages', () => {
  const out = stripTechnical('Something odd ECONNABORTED at http://10.0.0.5:80/ISAPI on 192.168.1.10:554 [x]\n  at stack');
  assert.ok(!/ECONN|http|stack|\[/.test(out), out);
  assert.match(out, /the network/);
  assert.equal(stripTechnical(''), 'Something went wrong.');
  assert.ok(stripTechnical('a'.repeat(400)).length <= 140);
});

test('recentProblems groups, orders newest first, caps and ignores INFO/old', () => {
  const now = 1_000_000_000_000;
  const entries = [
    { ts: now - 10, level: 'WARN', message: 'keepAlive failed: timeout' },
    { ts: now - 5, level: 'ERROR', message: 'keepAlive failed: ETIMEDOUT' },
    { ts: now - 1, level: 'INFO', message: 'all good' },
    { ts: now - 2 * 86_400_000, level: 'ERROR', message: 'old' },
    ...Array.from({ length: 8 }, (_, i) => ({ ts: now - 100 - i, level: 'WARN', message: `odd thing ${i}` })),
  ];
  const out = recentProblems(entries, now);
  assert.equal(out.length, MAX_PROBLEMS);
  assert.deepEqual(out[0], { text: 'A recorder stopped answering for a while.', ts: now - 5, count: 2, serious: true });
  assert.ok(!out.some((p) => p.text === 'old' || p.text === 'all good'));
  assert.deepEqual(recentProblems(null, now), []);
});

test('summarize gives plain headline and counts', () => {
  assert.equal(summarize([]).headline, 'No recorders added yet');
  const ok2 = summarize([{ name: 'a', status: 'online' }, { name: 'b', status: 'online' }]);
  assert.equal(ok2.headline, 'Everything is working');
  assert.equal(ok2.detail, '2 of 2 recorders are online.');
  assert.equal(summarize([{ name: 'a', status: 'online' }, { name: 'b', status: 'checking' }]).tone, 'unknown');
  const down = summarize([{ name: 'a', status: 'offline' }, { name: 'b', status: 'online' }]);
  assert.equal(down.headline, '1 recorder is not responding');
  assert.equal(down.tone, 'offline');
  assert.equal(summarize([{ name: 'a', status: 'auth' }]).tone, 'warn');
  assert.equal(summarize([{ name: 'a', status: 'online' }]).detail, '1 of 1 recorder is online.');
});

test('whenText says Today or Yesterday', () => {
  const now = new Date(2026, 11, 19, 12, 0).getTime();
  assert.match(whenText(now - 60_000, now), /^Today /);
  assert.match(whenText(now - 20 * 3_600_000, now), /^Yesterday /);
});
