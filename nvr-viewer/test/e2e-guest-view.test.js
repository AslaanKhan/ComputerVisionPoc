// The guest view end to end (spec §9.3, §13), through createApp on the Postgres stack: a camera link opens
// (/s/<token> -> the guest session), its live tile gets the camera list with just its camera and the media
// socket is let through; a clip link plays and downloads its own clip, and no other.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomBytes, createHash, createSecretKey } from 'node:crypto';
import { openTestDb } from './helpers/test-db.js';
import { seedUser, seedMembership, ownerRole, seedRecorder, seedCamera } from './helpers/db-seed.js';
import { createApp } from '../src/app.js';
import { CONFIG } from '../src/config.js';
import { CAPABILITY_MODULES } from '../src/server.js';
import { createPostgresStack } from '../src/compose/postgres-stack.js';
import { createOrgKeys } from '../src/crypto/org-keys.js';
import { createPasswordHasher } from '../src/identity/passwords.js';
import { syncCatalogue } from '../src/policy/sync.js';

const silent = { info() {}, warn() {}, error() {}, debug() {} };
const PID = 'e2e00001';
const CLIP = `rec_${PID}_1_20261221T100000_abcdef`;
const OTHER_CLIP = `rec_${PID}_1_20261221T110000_fedcba`;
const PACK = 'ev_20261221T100500_0a1b2c3d';
const OTHER_PACK = 'ev_20261221T110500_1a2b3c4d';
let t; let server; let base; let dir; let org;
const tokens = {};

/** A device service that lists two cameras and registers no stream (no device is ever reached). */
const service = {
  listCameras: async () => [1, 2].map((cameraNo) => ({ cameraNo, name: `Camera ${cameraNo}`,
    main: { id: `${cameraNo}01`, audio: '' }, sub: { id: `${cameraNo}02`, audio: '' } })),
  streamAddress: async () => null,
};
const media = { status: () => ({ running: false, reason: 'off', url: '/media' }), target: () => null, registerStream: async () => true };

async function linkFor(createdBy, columns) {
  const token = randomBytes(32).toString('base64url');
  const names = Object.keys(columns);
  await t.admin.query(`insert into app.share_links (org_id, token_hash, valid_from, valid_until, created_by, ${names.join(', ')})
    values ($1, $2, now() - interval '1 minute', now() + interval '1 hour', $3, ${names.map((_, i) => `$${i + 4}`).join(', ')})`,
  [org, createHash('sha256').update(token, 'utf8').digest(), createdBy, ...Object.values(columns)]);
  return token;
}

before(async () => {
  t = await openTestDb();
  await t.systemFor('src/server.js').system('policy-load', (q) => syncCatalogue(q));
  const orgKeys = createOrgKeys({ db: t.systemFor('src/crypto/org-keys.js'), masterKey: { kekId: 'file:v1', version: 1, key: createSecretKey(randomBytes(32)) } });
  const makeOrg = (slug, kind = 'business', plan = 'business') => t.db.system('bootstrap', async (q) => {
    const id = (await q.query('insert into app.orgs (slug, name, kind, plan_key) values ($1, $2, $3, $4) returning id', [slug, slug, kind, plan])).rows[0].id;
    await orgKeys.createForOrg(q, id);
    return id;
  });
  const platform = await makeOrg('platform', 'platform', 'internal');
  org = await makeOrg('moreyeahs');
  const site = (await t.admin.query("insert into app.sites (org_id, name) values ($1, 'Shop') returning id", [org])).rows[0].id;
  const recorder = await seedRecorder(t.admin, org, site, { publicId: PID });
  const camera1 = await seedCamera(t.admin, org, recorder, 1);
  await seedCamera(t.admin, org, recorder, 2);
  const owner = await seedUser(t.admin, 'owner@example.com');
  await seedMembership(t.admin, org, owner, await ownerRole(t.admin));
  for (const id of [CLIP, OTHER_CLIP]) {
    await t.admin.query(`insert into app.clips (id, org_id, recorder_id, recorder_public_id, camera_no, kind, state, bytes)
      values ($1, $2, $3, $4, 1, 'export', 'done', 16)`, [id, org, recorder, PID]);
  }
  tokens.camera = await linkFor(owner, { resource_type: 'camera', camera_id: camera1, permissions: ['live.view'] });
  tokens.clip = await linkFor(owner, { resource_type: 'clip', clip_id: CLIP, permissions: ['exports.download'] });
  for (const id of [PACK, OTHER_PACK]) {
    await t.admin.query(`insert into app.evidence_packs (id, org_id, clip_id, recorder_public_id, camera_no, state, watermark, exported_by_name)
      values ($1, $2, $3, $4, 1, 'done', false, 'Owner')`, [id, org, CLIP, PID]);
  }
  tokens.evidence = await linkFor(owner, { resource_type: 'evidence', evidence_id: PACK, permissions: ['evidence.download'] });

  dir = await mkdtemp(path.join(tmpdir(), 'nvr-e2e-guest-'));
  const file = path.join(dir, 'clip.mp4');
  await writeFile(file, Buffer.alloc(16, 1));
  const clips = { file: async () => ({ path: file, size: 16 }), status: async () => null, list: async () => [], stopAll: async () => undefined };
  // The packs store as the routes read it: each pack's camera, and its zip.
  const evidence = { status: (id) => ([PACK, OTHER_PACK].includes(id) ? { id, nvrId: PID, cameraNo: 1, state: 'done' } : null),
    file: async () => ({ path: file, size: 16, name: 'pack.zip' }), list: () => [], watermarkReady: () => true };
  const caps = Object.freeze(Object.fromEntries(CAPABILITY_MODULES.map((m) => [m, t.systemFor(m)])));
  const stack = createPostgresStack({ db: t.db, caps, orgKeys, env: { NVR_APP_PUBLIC_URL: 'http://localhost:8787' }, dataDir: dir,
    platformOrgId: platform, authRequired: true, totpForPasskey: true, logger: silent, hasher: createPasswordHasher() });
  const { recorders, views, tours, bookmarks, exportNotes } = stack.repos;
  server = createApp({ store: recorders, views, tours, bookmarks, exportNotes, service, media, clips, evidence, publicDir: CONFIG.publicDir,
    logger: silent, identity: stack.identity, legacyOrgId: null, audit: stack.audit });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  server?.closeAllConnections();
  await new Promise((r) => (server ? server.close(r) : r()));
  await t?.close();
  if (dir) await rm(dir, { recursive: true, force: true });
});

/** A browser: its own cookie jar. */
function browser() {
  const jar = new Map();
  const cookie = () => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
  const call = async (url) => {
    const res = await fetch(base + url, { redirect: 'manual', headers: { Origin: base, Cookie: cookie() } });
    for (const line of res.headers.getSetCookie()) {
      const [name, value] = line.split(';')[0].split('=');
      if (value) jar.set(name, value); else jar.delete(name);
    }
    const body = Buffer.from(await res.arrayBuffer());
    let json = null;
    try { json = JSON.parse(body.toString('utf8')); } catch { json = null; }
    return { status: res.status, body, json };
  };
  /** A WebSocket upgrade's status line (the media socket of a live tile). */
  call.upgrade = (url) => new Promise((resolve, reject) => {
    const req = http.request(base + url, { headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13',
      'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==', Origin: base, Cookie: cookie() } });
    req.on('upgrade', (res, socket) => { socket.destroy(); resolve(res.statusCode); });
    req.on('response', (res) => { res.resume(); resolve(res.statusCode); });
    req.on('error', reject);
    req.setTimeout(5000, () => req.destroy(new Error('no answer to the upgrade')));
    req.end();
  });
  return call;
}

test('a camera link: the guest opens it and its live tile gets its camera, and only that one', async () => {
  const guest = browser();
  const opened = await guest(`/s/${tokens.camera}`);
  assert.equal(opened.status, 302);
  const cameras = await guest(`/api/nvrs/${PID}/cameras`);
  assert.equal(cameras.status, 200, cameras.body.toString());
  assert.deepEqual(cameras.json.data.cameras.map((c) => c.cameraNo), [1]);
  const socket = await guest.upgrade(`/media/api/ws?src=nvr_${PID}_102`);
  assert.ok(![401, 403, 404].includes(socket), `the media socket is let through to the player server (${socket})`);
  assert.equal(await guest.upgrade(`/media/api/ws?src=nvr_${PID}_202`), 403, 'camera 2 is not the link\'s');
});

test('a clip link: the guest plays and downloads its clip, and no other', async () => {
  const guest = browser();
  assert.equal((await guest(`/s/${tokens.clip}`)).status, 302);
  const play = await guest(`/api/clips/${CLIP}/file`);
  assert.equal(play.status, 200, play.body.toString());
  const download = await guest(`/api/clips/${CLIP}/file?download=1`);
  assert.equal(download.status, 200, download.body.toString());
  assert.equal(download.body.length, 16);
  // Refused either way (404: nothing is held there, so nothing is told about it).
  assert.ok([403, 404].includes((await guest(`/api/clips/${OTHER_CLIP}/file?download=1`)).status), 'another clip of the same camera');
  assert.ok([403, 404].includes((await guest(`/api/nvrs/${PID}/cameras`)).status), 'a clip link is no camera link');
});

test('an evidence link: the guest downloads its pack, and no other', async () => {
  const guest = browser();
  assert.equal((await guest(`/s/${tokens.evidence}`)).status, 302);
  const download = await guest(`/api/evidence/${PACK}/file`);
  assert.equal(download.status, 200, download.body.toString());
  assert.ok([403, 404].includes((await guest(`/api/evidence/${OTHER_PACK}/file`)).status), 'another pack of the same camera');
  assert.ok([403, 404].includes((await guest(`/api/clips/${CLIP}/file`)).status), 'the clip the pack was made from is not shared');
});
