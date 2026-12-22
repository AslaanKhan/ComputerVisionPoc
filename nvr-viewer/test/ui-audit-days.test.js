// The audit viewer's days across a clock change (review item 14): a range counts calendar days, and a "To"
// day ends at the next local midnight, however long the day was. London: summer time ends on 25 October 2026
// (a 25-hour day) and starts on 29 March 2026 (a 23-hour day).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { auditQuery, exportRange, EXPORT_MAX_DAYS } from '../public/js/org/audit-model.js';

let keep;
before(() => { keep = process.env.TZ; process.env.TZ = 'Europe/London'; });
after(() => { if (keep === undefined) delete process.env.TZ; else process.env.TZ = keep; });

test('31 calendar days fit across the autumn and the spring change; 32 do not', () => {
  // Act
  const autumn = exportRange({ from: '2026-10-01', to: '2026-10-31' });
  const spring = exportRange({ from: '2026-03-15', to: '2026-04-14' });
  const tooLong = exportRange({ from: '2026-10-01', to: '2026-11-01' });

  // Assert
  assert.equal(EXPORT_MAX_DAYS, 31);
  assert.deepEqual(autumn, { from: '2026-09-30T23:00:00.000Z', to: '2026-11-01T00:00:00.000Z' });
  assert.deepEqual(spring, { from: '2026-03-15T00:00:00.000Z', to: '2026-04-14T23:00:00.000Z' });
  assert.match(tooLong.error, /at most 31 days/);
});

test('a "To" day of 25 or 23 hours ends at the next local midnight', () => {
  // Act / Assert
  assert.equal(auditQuery({ from: '2026-10-25', to: '2026-10-25' }).to, '2026-10-26T00:00:00.000Z');
  assert.equal(auditQuery({ from: '2026-03-29', to: '2026-03-29' }).to, '2026-03-29T23:00:00.000Z');
});
