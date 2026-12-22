// T3.19 / T3.8, spec §14.4 point 3: the live alert stream (GET /api/alerts/stream) sends each subscriber only
// the alerts of cameras it may see. One hub carries every org's alerts (as src/alerts does on the server);
// the app judges each alert against the subscriber's own rights, in the org it subscribed in.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openLeakApp } from './helpers/leak-app.js';
import { IPS } from './fixtures/tenancy.js';

/** A stand-in for src/alerts: a hub every org's alerts go through; no device, no ISUP. */
function fakeAlerts() {
  const subscribers = new Set();
  const recent = [];
  return {
    isIsup: () => true,
    status: async () => ({ events: true, talk: false }),
    hub: {
      subscribe: (fn) => { subscribers.add(fn); return () => subscribers.delete(fn); },
      recent: () => [...recent],
      publish: (alert) => { recent.push(alert); for (const fn of subscribers) fn(alert); },
      get count() { return subscribers.size; },
    },
    talk: { handleUpgrade: () => false },
  };
}

const ALERTS = Object.freeze([
  ['A1', 1], ['A1', 2], ['A2', 1], ['B1', 1], ['B1', 2], ['S1', 1],
]);

let L; let alerts;
before(async () => {
  alerts = fakeAlerts();
  L = await openLeakApp({ alerts });
});
after(async () => { await L?.close(); });

/** Opens the stream; returns its status and a function that reads the alert ids received so far, then closes. */
async function subscribe(call, headers = {}) {
  const abort = new AbortController();
  const res = await call.open('/api/alerts/stream', headers, abort.signal);
  if (res.status !== 200) {
    await res.body?.cancel();
    return { status: res.status, finish: async () => [] };
  }
  const reader = res.body.getReader();
  let text = '';
  const pump = (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        text += Buffer.from(value).toString('utf8');
      }
    } catch { /* aborted */ }
  })();
  // The first bytes (retry:) mean the subscription is in place.
  while (!text.includes('retry:')) await new Promise((r) => setTimeout(r, 10));
  return {
    status: 200,
    finish: async () => {
      await new Promise((r) => setTimeout(r, 100));
      abort.abort();
      await pump;
      return [...text.matchAll(/^id: (.+)$/gm)].map((m) => m[1]);
    },
  };
}

test('each subscriber gets only the alerts of cameras it may see, from its own org', async () => {
  const ids = L.world.ids;
  const who = {
    'acme-owner': [await L.signIn('acme-owner'), {}],
    'acme-operator': [await L.signIn('acme-operator'), {}],
    'acme-contractor': [await L.signIn('acme-contractor'), { 'X-Forwarded-For': IPS.contractor }],
    'beta-owner': [await L.signIn('beta-owner'), {}],
    'acme-viewer in beta': [await L.signIn('acme-viewer'), { 'X-Nvr-Org': ids.orgs.beta }],
  };
  const streams = {};
  for (const [name, [call, headers]] of Object.entries(who)) streams[name] = await subscribe(call, headers);
  assert.equal(streams['acme-owner'].status, 200, 'the owner may listen');
  assert.equal(streams['beta-owner'].status, 200);
  for (const [rec, cameraNo] of ALERTS) {
    alerts.hub.publish({ id: `${rec}-${cameraNo}`, nvrId: ids.recorders[rec].publicId, cameraNo, type: 'motion', at: Date.now() });
  }
  const got = {};
  for (const [name, s] of Object.entries(streams)) got[name] = { status: s.status, ids: await s.finish() };

  assert.deepEqual(got['acme-owner'].ids, ['A1-1', 'A1-2', 'A2-1']);
  assert.deepEqual(got['beta-owner'].ids, ['B1-1', 'B1-2']);
  // Partial rights: only what they hold, whatever it is; never another org's.
  const allowed = { 'acme-operator': ['A1-1', 'A1-2', 'A2-1'], 'acme-contractor': ['A2-1'], 'acme-viewer in beta': ['B1-1'] };
  for (const [name, mayGet] of Object.entries(allowed)) {
    const extra = got[name].ids.filter((id) => !mayGet.includes(id));
    assert.deepEqual(extra, [], `${name} (${got[name].status}) got alerts it may not see`);
  }
  for (let i = 0; i < 100 && alerts.hub.count > 0; i += 1) await new Promise((r) => setTimeout(r, 20));
  assert.equal(alerts.hub.count, 0, 'every closed stream unsubscribed');
});

test('the recent alerts in GET /api/alerts are filtered the same way', async () => {
  const owner = await L.signIn('acme-owner');
  const res = await owner('GET', '/api/alerts');
  assert.equal(res.status, 200, res.text);
  const seen = res.body.data.recent.map((a) => a.id);
  assert.deepEqual(seen.filter((id) => !id.startsWith('A')), [], 'no Beta or Solo alert in Acme\'s recent list');
});
