// The organisation a page is open in gets closed to the person (removed, suspended, deleted, support ended):
// the page is told once, so it can open again somewhere useful instead of standing there empty.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCaps } from '../public/js/caps.js';

const doc = (more = {}) => ({ version: '1', org: { id: 'o1', status: 'active' }, orgPerms: ['live.view'], ...more });

async function open(first, opts, load) {
  let policy;
  let told = 0;
  const caps = createCaps({ load, watch: (fn) => { policy = fn; return () => undefined; } });
  await caps.start(first, { ...opts, onGone: () => { told += 1; } });
  return { caps, change: async (v) => { policy(v); await new Promise((r) => setTimeout(r, 5)); }, told: () => told };
}
const notFound = async () => { throw Object.assign(new Error('Not found.'), { status: 404 }); };

test('removed from it: told once', async () => {
  const page = await open(doc(), {}, notFound);
  await page.change('2');
  await page.change('3');
  assert.equal(page.told(), 1);
});

test('suspended or deleted: told; staff helping inside it stay', async () => {
  const closed = doc({ org: { id: 'o1', status: 'pending_deletion' } });
  const person = await open(doc(), {}, async () => closed);
  await person.change('2');
  assert.equal(person.told(), 1);
  const staff = await open(doc(), {}, async () => ({ ...closed, support: { id: 's1' } }));
  await staff.change('2');
  assert.equal(staff.told(), 0);
  assert.equal(staff.caps.current().org.status, 'pending_deletion');
});

test('offline, or in no organisation to begin with: the page stays as it is', async () => {
  const offline = await open(doc(), {}, async () => { throw new Error('offline'); });
  await offline.change('2');
  assert.equal(offline.told(), 0);
  assert.equal(offline.caps.can('live.view'), true);
  const none = await open(null, { noOrg: true }, notFound);
  await none.change('2');
  assert.equal(none.told(), 0);
});
