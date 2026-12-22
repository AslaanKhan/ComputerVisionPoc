import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ADOPTED_KEY, adoptOldWall, scopedKey, setStorageScope } from '../public/js/storage-scope.js';
import { loadPaused, loadWallPrefs, savePaused, saveWallPrefs } from '../public/js/prefs.js';
import { viewMenuItems } from '../public/js/views.js';
import { viewsLocked } from '../public/js/view-actions.js';

function memoryStorage() {
  const map = new Map();
  return { map, getItem: (k) => (map.has(k) ? map.get(k) : null), setItem: (k, v) => map.set(k, String(v)), removeItem: (k) => map.delete(k) };
}

test('without an org (sign-in off) the keys are exactly as before; with one, each org keeps its own wall', () => {
  const before = globalThis.localStorage;
  const storage = memoryStorage();
  globalThis.localStorage = storage;
  try {
    setStorageScope(null);
    assert.equal(scopedKey('nvr-wall'), 'nvr-wall');
    savePaused(['a1b2c3d4:1']);
    assert.ok(storage.map.has('nvr-paused'));

    storage.setItem(ADOPTED_KEY, 'o0'); // the old wall went somewhere already: nothing is copied
    setStorageScope('0193f3a0-1111-7000-8000-000000000001');
    assert.equal(scopedKey('nvr-wall'), 'nvr-wall@0193f3a0-1111-7000-8000-000000000001');
    assert.deepEqual(loadPaused(), [], 'another org starts with nothing paused');
    saveWallPrefs({ ...loadWallPrefs(), tiles: [{ nvrId: 'a1b2c3d4', cameraNo: 2 }, null, null, null] });
    assert.ok(storage.map.has('nvr-wall@0193f3a0-1111-7000-8000-000000000001'));
    assert.equal(storage.map.has('nvr-wall'), false);

    setStorageScope('o2');
    assert.deepEqual(loadWallPrefs().tiles.filter(Boolean), [], 'org o2 does not see the first org\'s wall');
    setStorageScope('../etc');
    assert.equal(scopedKey('nvr-wall'), 'nvr-wall', 'an odd id is not used in a key');
  } finally {
    setStorageScope(null);
    globalThis.localStorage = before;
  }
});

test('the wall built before orgs is copied once into the first org, never over its own, and left in place', () => {
  const before = globalThis.localStorage;
  const storage = memoryStorage();
  globalThis.localStorage = storage;
  try {
    const wall = JSON.stringify({ tiles: [{ nvrId: 'a1b2c3d4', cameraNo: 2 }] });
    storage.setItem('nvr-wall', wall);
    storage.setItem('nvr-paused', '["a1b2c3d4:1"]');
    storage.setItem('nvr-rail@o1', '{"mine":true}');
    setStorageScope('o1');
    assert.equal(storage.getItem('nvr-wall@o1'), wall, 'the old wall is now the first org\'s');
    assert.equal(storage.getItem('nvr-paused@o1'), '["a1b2c3d4:1"]');
    assert.equal(storage.getItem('nvr-rail@o1'), '{"mine":true}', 'a key the org has is kept');
    assert.equal(storage.getItem('nvr-wall'), wall, 'the old key stays for sign-in off');
    assert.equal(storage.getItem(ADOPTED_KEY), 'o1');

    setStorageScope('o2');
    assert.equal(storage.getItem('nvr-wall@o2'), null, 'only once: the next org starts fresh');
    assert.deepEqual(adoptOldWall('o3', storage), []);
    assert.deepEqual(adoptOldWall('o3', null), [], 'no storage: nothing to do');
  } finally {
    setStorageScope(null);
    globalThis.localStorage = before;
  }
});

test('the View menu: without the right, saving and deleting views are off with the reason', () => {
  const views = { status: 'ready', views: [{ id: 'v-1', name: 'Entrances' }] };
  const base = { viewId: 'v-1', dirty: true, views, onPick() {}, onSaveAs() {}, onSaveChanges() {}, onDelete() {} };
  const open = viewMenuItems(base).map((i) => i.label).filter(Boolean);
  assert.ok(open.includes('Save changes to “Entrances”') && open.includes('Delete “Entrances”…'));
  const locked = viewMenuItems({ ...base, canManage: 'Your role can\'t change the saved views' });
  const saveAs = locked.find((i) => i.label === 'Save as view…');
  assert.equal(saveAs.disabled, true);
  assert.equal(saveAs.reason, 'Your role can\'t change the saved views');
  assert.equal(locked.some((i) => String(i.label ?? '').startsWith('Delete') || String(i.label ?? '').startsWith('Save changes')), false);

  assert.equal(viewsLocked({ feature: () => true, can: () => true }), null);
  assert.equal(viewsLocked({ feature: () => true, can: () => false }), 'Your role can\'t change the saved views');
  assert.equal(viewsLocked({ feature: () => false, can: () => true }), 'Saved views are not in your plan');
});
