// T3.4: every row of the hand-written intended-rights table, against can() with snapshots read from the real
// schema by readSnapshot (test/fixtures/tenancy.js).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openTestDb } from './helpers/test-db.js';
import { buildTenancy, DAY, NIGHT, IPS } from './fixtures/tenancy.js';
import { INTENDED_RIGHTS } from './fixtures/intended-rights.js';

let t;
let world;

before(async () => {
  t = await openTestDb();
  world = await buildTenancy(t);
});
after(async () => { await t?.close(); });

const describe = ([who, perm, res, , opts = {}]) =>
  `${who} ${perm} ${res ?? '(platform)'}${Object.keys(opts).length ? ` ${JSON.stringify(opts)}` : ''}`;

test('the intended-rights table is big enough to matter, and well formed', () => {
  assert.ok(INTENDED_RIGHTS.length >= 150, `${INTENDED_RIGHTS.length} rows`);
  const seen = new Set();
  for (const row of INTENDED_RIGHTS) {
    const key = describe(row);
    assert.equal(seen.has(key), false, `duplicate row: ${key}`);
    seen.add(key);
  }
});

test('every principal gets exactly its intended rights (table)', async () => {
  const wrong = [];
  for (const row of INTENDED_RIGHTS) {
    const [who, perm, res, want, opts = {}] = row;
    const d = await world.decide({ who, perm, res, at: opts.at === 'night' ? NIGHT : DAY,
      ip: IPS[opts.ip ?? 'office'], auth: opts.auth, totp: opts.totp });
    const got = d.allow ? 'ALLOW' : d.code;
    if (got !== want) wrong.push(`${describe(row)}: want ${want}, got ${got}`);
  }
  assert.deepEqual(wrong, []);
});

test('the world: one platform org, the integrator\'s customers under it, a suspended org', async () => {
  const orgs = (await t.admin.query('select slug, kind, status, parent_org_id from app.orgs order by slug')).rows;
  const bySlug = Object.fromEntries(orgs.map((o) => [o.slug, o]));
  assert.equal(orgs.filter((o) => o.kind === 'platform').length, 1);
  assert.equal(bySlug.acme.parent_org_id, world.ids.orgs.secureco);
  assert.equal(bySlug.beta.parent_org_id, world.ids.orgs.secureco);
  assert.equal(bySlug.closed.status, 'suspended');
  assert.equal(bySlug.solo.kind, 'personal');
});
