// The desktop app's Updates and Help in Settings, and lists read again when somebody comes back to them.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { installAuthDom, settle } from './helpers/auth-dom.js';
import { FakeElement } from './helpers/fake-dom.js';
import { AWAY_MS, isBusy, keepFresh } from '../public/js/fresh-page.js';

let dom; let mods;
before(async () => {
  dom = installAuthDom();
  mods = { ...await import('../public/js/desktop/updates-block.js'), ...await import('../public/js/desktop/help-block.js'), ...await import('../public/js/desktop/release-notes.js') };
});
after(() => dom.restore());

const NOTES = [{ version: '1.3.0', date: '2026-12-24', items: [{ kind: 'new', text: 'A thing' }, { kind: 'security', text: 'A hole closed' }] }];
const OFFER = { stage: 'available', version: '1.3.0', notes: NOTES, hasSecurityFix: true, mode: 'ask' };
const button = (root, text) => root.querySelectorAll('button').find((b) => dom.texts(b).trim() === text);

function openUpdates(update, more = {}) {
  const calls = [];
  const client = {
    saveSettings: async (s) => { calls.push(s); return { update: { ...update, mode: s.updateMode } }; }, checkUpdate: async () => { calls.push('check'); return OFFER; },
    installUpdate: async () => { calls.push('install'); return { ...OFFER, stage: 'downloading', percent: 3 }; }, whatsNewSeen: async () => { calls.push('seen'); }, whatsNew: async () => ({ notes: NOTES }), ...more,
  };
  const block = mods.updatesBlock({ version: '1.2.0' }, { client, onLook: () => calls.push('look') });
  block.render({ update });
  return { block, calls, texts: () => dom.texts(block.node) };
}

test('an offered version says what is in it before it is installed, security first', async () => {
  const w = openUpdates({ stage: 'none', checkedAt: Date.now(), mode: 'ask' });
  assert.match(w.texts(), /This is the newest version\. Checked/);
  assert.equal(button(w.block.node, 'Install and restart'), undefined);
  button(w.block.node, 'Check for updates').click();
  await settle();
  assert.match(w.texts(), /1\.3\.0 is ready to install.*Includes a security fix.*Security.*A hole closed.*New.*A thing/s);
  button(w.block.node, 'Install and restart').click();
  await settle();
  assert.match(w.texts(), /Downloading version 1\.3\.0… 3%/);
  assert.deepEqual(w.calls, ['check', 'install', 'look']);
});

test('when to install is saved; a refusal puts the choice back', async () => {
  const w = openUpdates(OFFER);
  const choice = w.block.node.querySelector('select');
  choice.value = 'night'; choice.dispatch('change'); await settle();
  assert.deepEqual(w.calls, [{ updateMode: 'night' }]);
  assert.match(w.texts(), /always on/);
  const bad = openUpdates(OFFER, { saveSettings: async () => { throw new Error('No connection.'); } });
  const other = bad.block.node.querySelector('select');
  other.value = 'close'; other.dispatch('change'); await settle();
  assert.equal(other.value, 'ask');
  assert.match(bad.texts(), /No connection\./);
});

test('an update that did not install is said; one that waits says when it installs', () => {
  assert.match(openUpdates({ ...OFFER, notInstalled: '1.3.0' }).texts(), /started but did not install/);
  assert.match(mods.updateText({ stage: 'ready', version: '1.3.0', mode: 'close' }), /installs when you close the app/);
});

test('after an update: said once, and closing it notes that', async () => {
  const w = openUpdates(OFFER);
  const whatsNew = { version: '1.2.0', notes: NOTES, hasSecurityFix: false };
  w.block.render({ update: OFFER, whatsNew });
  w.block.render({ update: OFFER, whatsNew });
  const bars = dom.body.querySelectorAll('.app-updated');
  assert.equal(bars.length, 1);
  assert.match(dom.texts(bars[0]), /Updated to version 1\.2\.0/);
  bars[0].querySelectorAll('button').at(-1).click();
  assert.equal(dom.body.querySelector('.app-updated'), null);
  assert.deepEqual(w.calls, ['seen']);
});

test('help: problems first with what to do, a report without names, and the usual questions', async () => {
  const calls = [];
  const checks = [{ ok: true, title: 'Clock right', detail: '', fix: '' }, { ok: false, title: 'No server', detail: 'Refused.', fix: 'Check the internet.' }];
  const body = mods.helpBody({ client: { check: async () => ({ checks, report: 'REPORT' }), restart: async () => { calls.push('restart'); }, openLogs: async () => { throw new Error('No folder.'); } },
    reload: () => calls.push('reload'), copy: async (t) => { calls.push(t); } });
  button(body, 'Find out what is wrong').click(); await settle();
  assert.match(dom.texts(body), /One thing needs attention\..*No server.*Check the internet\..*Clock right/s);
  for (const text of ['Copy for support', 'Refresh', 'Restart the app']) { button(body, text).click(); await settle(); }
  assert.deepEqual(calls, ['REPORT', 'reload', 'restart']);
  button(body, 'Open log files').click(); await settle();
  assert.match(dom.texts(body), /No folder\./);
  assert.equal(body.querySelectorAll('details').length, mods.QUESTIONS.length);
});

test('a list is read again after being away a while, not while somebody is typing or a window is open', () => {
  const root = new FakeElement('section');
  dom.body.append(root);
  let at = 0; let again = 0; let shown = true;
  const w = keepFresh({ root, isShown: () => shown, again: () => { again += 1; }, win: { addEventListener() {} }, now: () => at });
  const away = (ms) => { w.left(); at += ms; w.back(); };
  away(AWAY_MS - 1); assert.equal(again, 0);
  away(AWAY_MS); assert.equal(again, 1);
  shown = false; away(AWAY_MS); assert.equal(again, 1);
  shown = true;
  const form = new FakeElement('form');
  root.append(form);
  assert.equal(isBusy(root), true);
  away(AWAY_MS); assert.equal(again, 1);
  form.setAttribute('role', 'search');
  assert.equal(isBusy(root), false, 'a search box is no work in progress');
  const input = new FakeElement('input');
  form.append(input); input.focus();
  assert.equal(isBusy(root), true);
  document.activeElement = null;
});
