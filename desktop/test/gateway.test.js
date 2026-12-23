import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mayGoDirect } from '../src/gateway/capabilities.js';
import { TOKEN_COOKIE } from '../src/gateway/gateway.js';
import { L1, L2, OWNER_DOC, S1, S2, SESSION, startWorld } from './helpers/world.js';

const placeOf = (list) => Object.fromEntries(list.map((n) => [n.id, n.desktop?.place ?? 'server']));

test('nothing answers without the app\'s own token, from another address or from another site\'s page', async (t) => {
  const w = await startWorld(t);
  assert.equal((await w.call('GET', '/', {})).status, 200);
  for (const cookie of ['', `${TOKEN_COOKIE}=wrong`]) assert.equal((await w.call('GET', '/api/nvrs', { cookie })).status, 403);
  assert.equal((await w.call('GET', '/api/nvrs', { headers: { origin: 'https://evil.example' } })).status, 403);
  assert.equal(await w.live(`nvr_${L1}_101`, { cookie: '' }), 'refused 403');
});

test('the page never gets the server\'s session cookie, and the server gets it on every request', async (t) => {
  const w = await startWorld(t, { signIn: false });
  const signIn = await w.call('POST', '/api/auth/sign-in', { body: { email: 'a@example.com', password: 'made-up' } });
  assert.equal(signIn.headers.get('set-cookie'), null);
  await w.call('GET', '/api/me');
  const asked = w.server.asked.at(-1);
  assert.equal(asked.headers.cookie, SESSION);
  assert.equal(asked.headers[TOKEN_COOKIE], undefined);
  assert.equal(asked.headers.origin, w.server.base.slice(0, -1));
});

test('before signing in, this PC\'s recorders are not reachable either', async (t) => {
  const w = await startWorld(t, { signIn: false });
  assert.equal((await w.call('GET', '/api/nvrs')).status, 401);
  assert.equal((await w.call('GET', `/api/nvrs/${L1}/cameras`)).status, 401);
  assert.equal(await w.live(`nvr_${L1}_101`), 'refused 403');
});

test('one list: the server\'s recorders, this PC\'s own, and a recorder on both only once', async (t) => {
  const w = await startWorld(t);
  const { data } = await w.call('GET', '/api/nvrs');
  assert.deepEqual(placeOf(data), { [S1]: 'server', [S2]: 'both', [L1]: 'pc' });
  assert.equal(data.find((n) => n.id === S2).desktop.direct, true);
});

test('a recorder on both sides plays directly, and through the server when the direct link fails', async (t) => {
  const w = await startWorld(t);
  assert.equal(await w.live(`nvr_${S2}_102`), 'engine');
  assert.match(w.engine.asked.at(-1).path, new RegExp(`src=nvr_${L2}_102`));
  assert.equal(await w.live(`nvr_${S1}_102`), 'server');
  assert.equal(await w.live(`nvr_${L1}_102`), 'engine');
  w.engine.state.socketsRefused = true;
  assert.equal(await w.live(`nvr_${S2}_102`), 'server');
  assert.equal((await w.call('GET', '/api/nvrs')).data.find((n) => n.id === S2).desktop.direct, false);
});

test('pictures, recordings and health come directly; settings always go through the server', async (t) => {
  const w = await startWorld(t);
  assert.equal((await w.call('GET', `/api/nvrs/${S2}/snapshot/101`)).data.from, 'engine');
  assert.equal((await w.call('GET', `/api/nvrs/${S2}/recordings?from=x`)).data.from, 'engine');
  assert.equal(w.engine.asked.at(-1).search, '?from=x');
  assert.equal((await w.call('GET', `/api/nvrs/${S2}/playback/nvr_${L2}_pb_1_1790000000_abcdef`)).data.from, 'engine');
  assert.equal((await w.call('GET', `/api/nvrs/${S2}/health`)).data.from, 'engine');
  assert.equal((await w.call('GET', `/api/nvrs/${S2}/settings`)).data.from, 'server');
  assert.equal((await w.call('GET', `/api/nvrs/${S2}/cameras`)).data.cameras[0].uuid, 'uuid-1');
});

test('someone with limits on a recorder is never sent around the server', async (t) => {
  const narrow = { ...OWNER_DOC, orgPerms: [], recorderPerms: { [S2]: ['live.view'] }, cameraPerms: { [`${S2}:1`]: ['playback.view'] } };
  const w = await startWorld(t, { doc: narrow });
  assert.equal(await w.live(`nvr_${S2}_102`), 'engine', 'standard live on every camera is theirs');
  assert.equal(await w.live(`nvr_${S2}_101`), 'server', 'high quality is not');
  assert.equal((await w.call('GET', `/api/nvrs/${S2}/recordings`)).data.from, 'server', 'recordings of one camera only');
  for (const constraints of [{ until: Date.now() + 1e6, playbackMaxDays: null }, { until: null, playbackMaxDays: 7 }]) {
    const limited = await startWorld(t, { doc: { ...OWNER_DOC, constraints } });
    assert.equal((await limited.call('GET', `/api/nvrs/${S2}/recordings`)).data.from, 'server');
  }
});

test('the page may use this PC\'s recorders, and reads its rights again when they change', async (t) => {
  const w = await startWorld(t);
  w.server.state.headers = { 'x-nvr-policy': 'v1' };
  const { data, headers } = await w.call('GET', '/api/me/capabilities');
  assert.ok(data.recorderPerms[L1].includes('live.view'));
  assert.equal(data.recorderPerms[L2], undefined, 'shown as the server\'s, with the server\'s rights');
  assert.ok(!data.recorderPerms[L1].includes('talk.use'));
  assert.equal(headers.get('x-nvr-policy'), data.version);
  w.engine.routes['GET /api/nvrs'] = [];
  const after = await w.call('GET', '/api/nvrs');
  assert.notEqual(after.headers.get('x-nvr-policy'), data.version);
});

test('adding by address stays on this PC; one that dials in goes to the server', async (t) => {
  const w = await startWorld(t);
  w.server.routes['POST /api/nvrs'] = () => [201, { id: 'aaaa0009' }];
  assert.equal((await w.call('POST', '/api/nvrs', { body: { name: 'New', host: '192.168.1.7', password: 'made-up-secret' } })).data.id, 'bbbb0003');
  assert.doesNotMatch(JSON.stringify(w.server.asked.map((a) => a.body)), /made-up-secret/);
  assert.equal((await w.call('POST', '/api/nvrs', { body: { name: 'New', registrationId: 'NVR9' } })).data.id, 'aaaa0009');
});

test('without the server, this PC\'s recorders and the direct ones go on', async (t) => {
  const w = await startWorld(t);
  await w.server.close();
  const me = await w.call('GET', '/api/me');
  assert.equal(me.data.user.id, 'u1');
  const { data } = await w.call('GET', '/api/nvrs');
  assert.deepEqual(placeOf(data), { [S1]: 'server', [S2]: 'both', [L1]: 'pc' });
  assert.equal(await w.live(`nvr_${S2}_102`), 'engine');
  const cameras = (await w.call('GET', `/api/nvrs/${S2}/cameras`)).data.cameras;
  assert.equal(cameras[0].main.stream, `nvr_${S2}_101`);
  assert.equal((await w.call('GET', `/api/nvrs/${S1}/health`)).data.status, 'offline');
  const settings = await w.call('GET', `/api/nvrs/${S2}/settings`);
  assert.equal(settings.status, 503);
  assert.equal(settings.json.code, 'OFFLINE');
  assert.equal((await w.call('GET', '/api/status')).data.desktop.serverReached, false);
});

test('signing out, or a session the server ended, forgets who was here', async (t) => {
  const w = await startWorld(t);
  assert.equal((await w.call('POST', '/api/auth/sign-out', { body: {} })).status, 204);
  assert.equal(w.memory.get('me'), undefined);
  assert.equal(w.memory.get('nvrs'), undefined);
  assert.equal((await w.call('GET', `/api/nvrs/${L1}/cameras`)).status, 401);

  const ended = await startWorld(t);
  ended.server.routes['GET /api/me'] = () => [401, { success: false, code: 'UNAUTHENTICATED' }];
  assert.equal((await ended.call('GET', '/api/me')).status, 401);
  await ended.server.close();
  assert.equal((await ended.call('GET', '/api/me')).status, 401, 'not remembered while offline either');
});

test('signing out works while the server is away', async (t) => {
  const w = await startWorld(t);
  await w.server.close();
  assert.equal((await w.call('POST', '/api/auth/sign-out', { body: {} })).status, 204);
  assert.equal((await w.call('GET', '/api/me')).status, 401);
});

test('saved videos of both sides in one list; each one\'s requests go to its own side', async (t) => {
  const w = await startWorld(t);
  const { data } = await w.call('GET', '/api/clips');
  assert.equal(data.clips.length, 2);
  assert.equal(data.available, true);
  assert.equal((await w.call('DELETE', `/api/clips/rec_${L1}_1_20260101T000000_abcdef`)).data.from, 'engine');
});

test('someone with no recorder on this PC adds no requests to the server', async (t) => {
  const w = await startWorld(t, { engineOn: false });
  assert.ok(!w.server.paths().some((p) => p.endsWith('/overview')));
  assert.deepEqual(placeOf((await w.call('GET', '/api/nvrs')).data), { [S1]: 'server', [S2]: 'server' });
  assert.equal((await w.call('POST', '/api/nvrs', { body: { host: '192.168.1.7' } })).status, 503);
});

test('an organisation page says which organisation it means', async (t) => {
  const w = await startWorld(t);
  await w.call('GET', '/api/org/members', { headers: { 'x-nvr-org': 'org7' } });
  assert.equal(w.server.asked.at(-1).headers['x-nvr-org'], 'org7');
});

test('while the app starts, questions about recorders wait for the engine instead of calling them lost', async (t) => {
  const w = await startWorld(t, { signIn: false, waitForEngine: true, values: { pairs: { [S2]: L2 } } });
  const signedIn = await w.call('POST', '/api/auth/sign-in', { body: { email: 'someone@example.com', password: 'made-up' } });
  assert.equal(signedIn.status, 200, 'signing in does not wait');
  await w.call('GET', '/api/me');
  const asked = w.call('GET', '/api/nvrs');
  const early = await Promise.race([asked.then(() => 'answered'), new Promise((r) => { setTimeout(() => r('waiting'), 100); })]);
  assert.equal(early, 'waiting');
  await w.startEngine();
  const list = (await asked).data;
  assert.deepEqual(list.find((n) => n.id === S2).desktop, { place: 'both', localId: L2, direct: true });
  assert.ok(list.some((n) => n.id === L1));
});

test('a stream the recorder opens but cannot play here comes through the server the next time', async (t) => {
  const w = await startWorld(t);
  assert.equal(await w.live(`nvr_${S2}_101`), 'engine');
  w.engine.state.says = '{"type":"error","value":"no"}';
  await w.live(`nvr_${S2}_101`);
  assert.equal(await w.live(`nvr_${S2}_101`), 'server');
  delete w.engine.state.says;
  assert.equal(await w.live(`nvr_${S2}_102`), 'engine', 'only that stream');
});

// --- found by the review ---------------------------------------------------------------------------

const until = async (is) => { for (let i = 0; i < 200 && !is(); i += 1) await new Promise((r) => { setTimeout(r, 10); }); return is(); };

test('a refused login is not tried again by itself, only after the recorder was edited', async (t) => {
  const w = await startWorld(t);
  const checks = () => w.engine.paths().filter((p) => p === `GET /api/nvrs/${L2}/health`).length;
  w.engine.routes[`GET /api/nvrs/${L2}/health`] = { status: 'auth' };
  await w.gateway.pairing.checkAll();
  const after = checks();
  await w.gateway.pairing.checkAll();
  await w.gateway.pairing.checkAll();
  assert.equal(checks(), after);
  assert.equal(w.gateway.pairing.isRefused(L2), true);
  assert.equal(w.gateway.pairing.isDirect(S2), false);
  w.engine.routes['GET /api/nvrs'] = [{ id: L2, name: 'Office here', updatedAt: '2' }];
  w.engine.routes[`GET /api/nvrs/${L2}/health`] = { status: 'online' };
  await w.gateway.readLocal();
  await w.gateway.pairing.checkAll();
  assert.equal(w.gateway.pairing.isDirect(S2), true);
});

test('recordings limited on one recorder come through the server, whatever is allowed elsewhere', () => {
  const doc = (more) => ({ ...OWNER_DOC, orgPerms: [], recorderPerms: { [S1]: ['playback.view'], [S2]: ['playback.view'] }, constraints: { until: null, playbackMaxDays: null, ...more } });
  assert.equal(mayGoDirect(doc({ playbackOpen: [S1] }), S1, 'playback.view'), true);
  assert.equal(mayGoDirect(doc({ playbackOpen: [S1] }), S2, 'playback.view'), false);
  assert.equal(mayGoDirect(doc(), S1, 'playback.view'), false, 'a server that does not say');
  assert.equal(mayGoDirect(OWNER_DOC, S1, 'playback.view'), true);
});

test('a right taken away on the server also ends video that comes straight from the recorder', async (t) => {
  const w = await startWorld(t, { rightsMs: 20 });
  const open = () => new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port: w.port, path: `/media/api/ws?src=nvr_${S2}_101`, headers: { cookie: `${TOKEN_COOKIE}=${w.gateway.token}`, connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-key': 'AAAAAAAAAAAAAAAAAAAAAA==', 'sec-websocket-version': '13' } });
    req.on('upgrade', (_res, socket) => { socket.on('error', () => {}); socket.resume(); resolve(socket); });
    req.end();
  });
  const socket = await open();
  await new Promise((r) => { setTimeout(r, 80); });
  assert.equal(socket.destroyed, false, 'goes on while it is allowed');
  w.server.routes['GET /api/me/capabilities'] = { ...OWNER_DOC, orgPerms: ['live.view'] };
  assert.equal(await until(() => socket.destroyed || socket.readableEnded), true, 'no longer full quality');
  socket.destroy();
});

test('in no organisation any more, or refused the list: nothing of the server is used or shown', async (t) => {
  const w = await startWorld(t);
  w.server.routes['GET /api/me/capabilities'] = () => [404, { success: false, code: 'NO_ORG' }];
  await w.call('GET', '/api/me/capabilities');
  assert.equal(w.memory.get('me').capabilities, null);
  w.server.routes['GET /api/nvrs'] = () => [403, { success: false, code: 'PERMISSION_DENIED' }];
  assert.deepEqual((await w.call('GET', '/api/nvrs')).data.map((n) => n.desktop?.place), ['pc', 'pc']);
  assert.deepEqual(w.memory.get('nvrs'), []);
});
